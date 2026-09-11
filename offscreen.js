// offscreen.js — translation + classification.
//
// Translation uses ONLY Chrome's built-in, on-device Translator API (plus
// LanguageDetector to figure out each segment's source language). A small
// local fallback model (Xenova/opus-mt-mul-en) used to sit behind this as
// an automatic fallback for browsers where the built-in API isn't
// available or a language isn't downloaded yet — removed (improvements.txt
// root cause O / P38) at the user's explicit request: it added real weight
// (a whole second ML model bundle) for a fallback that was always going
// to be lower quality anyway, and quietly masked the "you need to enable
// on-device translation" problem instead of surfacing it. Now: if a
// segment needs translation and the built-in API can't do it right now
// (not present on this Chrome, or its model isn't downloaded), that
// segment is skipped rather than fed to the English-only classifier
// untranslated or through a worse translator — see translateIfNeeded()
// and the untranslatableCount this file reports back to content.js, which
// surfaces it prominently (badge text + the toolbar icon's own badge, set
// by background.js) rather than silently degrading.
//
// Availability of self.Translator / self.LanguageDetector varies by
// Chrome version and rollout stage. Everything below feature-detects
// first and logs clearly which path actually ran, since silent fallbacks
// here would just create the same "why isn't this working" confusion as
// last time.

// 2026-09-11: the classifier itself (bart-large-mnli, transformers.js)
// moved into a dedicated Worker — see classifier-worker.js's own top-of-
// file comment for the full reasoning (a real "popup intermittently
// doesn't open" report, tracking page load/reload). This file no longer
// imports transformers.js directly at all; classifyBatch() below is the
// only interface to it now.

// NEUTRAL_LABEL must stay in sync with the copy hardcoded in content.js —
// that's how content.js knows which of the returned labels to exclude when
// picking a "top" gambling label, and how it looks up this label's own
// score to gate flags against (see NEUTRAL_MARGIN in content.js).
//
// This used to run with multi_label: false (softmax across all three
// labels) so a segment had to explicitly beat "unrelated" to score high.
// That backfired badly: multi_label: false only softmaxes the raw
// entailment logit per label (contradiction is never consulted), and
// bart-large-mnli's raw entailment logits for these three hypotheses sit
// close together regardless of content — even blatant gambling ad copy
// landed at ~0.35, indistinguishable from genuinely benign text, and
// recall collapsed. multi_label: true instead scores each label
// independently via sigmoid(entailment vs. contradiction), which is far
// more discriminative (it's what produced the original 0.83/0.72 bug
// report). content.js now does the "must beat neutral" check itself,
// explicitly, using this label's own independently-scored value instead
// of relying on softmax to do it implicitly (see improvements.txt).
const NEUTRAL_LABEL = 'general content unrelated to gambling or casino games';
const CANDIDATE_LABELS = [
  'an advertisement or promotion for online gambling',
  'a social casino or free-coin casino-style game',
  NEUTRAL_LABEL
];

// Must match MIN_SEGMENT_WORDS in content.js (improvements.txt P30) — that
// filter only sees PRE-translation length; a short non-English phrase can
// translate down to fewer words than this (e.g. "9th floor twist," 3
// words post-translation, translationPath: "builtin" — the original was
// presumably longer before translation shrank it). Used below as the
// final "still too short even after pooling" floor, not as a standalone
// check on its own — see poolShortSegments().
const MIN_POST_TRANSLATION_WORDS = 4;
// Segments below this are eligible to be pooled with their neighbors
// (improvements.txt P31) — deliberately higher than
// MIN_POST_TRANSLATION_WORDS: this targets root cause A's broader
// "unreliable, not just literally below the floor" range, per the user's
// own suggested 6-8 word starting point (picked the upper end).
const SHORT_SEGMENT_WORD_THRESHOLD = 8;
// Total word cap for a pooled segment — explicit placeholder pending real
// research into bart-large-mnli/MultiNLI's typical training premise
// length (see improvements.txt P31), not derived from that research yet.
// This project's own empirical data so far is a mixed signal (clean
// margins observed around 28-36 words, but root cause M shows even
// 15-25-word text isn't uniformly reliable either) — 40 is a reasonable
// starting point between those, not a settled value.
const MAX_POOLED_SEGMENT_WORDS = 40;

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

// A pooled segment's translationPath: 'builtin' if ANY of its parts was
// actually translated, else 'none' (every part was already English).
// Simpler than the old worst-of-several-paths ranking this used to need —
// now that the local-model/degenerate-fallback paths ('local', 'original')
// can no longer occur among classified results at all (untranslatable
// segments are skipped entirely — see translateIfNeeded()), there's no
// "worse" path left to rank against 'builtin'/'none'.
function pooledTranslationPath(paths) {
  return paths.includes('builtin') ? 'builtin' : 'none';
}

// Pools adjacent short (post-translation) segments together up to
// MAX_POOLED_SEGMENT_WORDS instead of classifying each alone or dropping
// them outright (improvements.txt P31/P32). Runs POST-translation —
// unlike content.js's own P10/P12 heading/paragraph merges, which run
// pre-translation on the original page text — specifically because
// translation itself can shrink word count below the reliable range (root
// cause L); a segment already long enough pre-translation can still need
// pooling once translated. `translated` is [{ text, path }] in the same
// order segments arrived in (extractSegments()'s output order — mostly,
// but not perfectly, DOM order; see changes.txt for the known caveat
// about content.js's img-alt-text segments not being interleaved with the
// heading/paragraph ones).
function poolShortSegments(translated) {
  const pooled = [];
  let bucket = null; // { texts: [], paths: [], words: number }

  function flushBucket() {
    if (!bucket) return;
    if (bucket.words >= MIN_POST_TRANSLATION_WORDS) {
      pooled.push({
        text: bucket.texts.join(' '),
        path: pooledTranslationPath(bucket.paths),
        pooled: bucket.texts.length > 1
      });
    }
    // else (P32): still under the hard floor even after pooling
    // everything available to it (e.g. the last short segment on the
    // page, with nothing left to pool with) — drop it, same as a plain
    // post-translation word-count check would have.
    bucket = null;
  }

  for (const item of translated) {
    const words = wordCount(item.text);
    if (words >= SHORT_SEGMENT_WORD_THRESHOLD) {
      // Long enough to stand alone — flush whatever was mid-pool first,
      // so a long segment never silently absorbs unrelated short ones
      // around it, then push this one through unpooled.
      flushBucket();
      pooled.push({ text: item.text, path: item.path, pooled: false });
      continue;
    }
    if (!bucket) bucket = { texts: [], paths: [], words: 0 };
    if (bucket.texts.length > 0 && bucket.words + words > MAX_POOLED_SEGMENT_WORDS) {
      flushBucket();
      bucket = { texts: [], paths: [], words: 0 };
    }
    bucket.texts.push(item.text);
    bucket.paths.push(item.path);
    bucket.words += words;
  }
  flushBucket();
  return pooled;
}

// ---------- classifier worker (2026-09-11 — see classifier-worker.js's
// own top-of-file comment for why the classifier moved off this
// document's own thread) ----------

let classifierWorker = null;
let workerRequestCounter = 0;
const pendingWorkerRequests = new Map(); // requestId -> {resolve, reject}

function getClassifierWorker() {
  if (classifierWorker) return classifierWorker;
  classifierWorker = new Worker(new URL('classifier-worker.js', self.location.href), { type: 'module' });
  classifierWorker.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.type !== 'CLASSIFY_BATCH_RESULT') return;
    const pending = pendingWorkerRequests.get(message.requestId);
    if (!pending) return; // already settled (e.g. by the error handler below) or an unrecognized id
    pendingWorkerRequests.delete(message.requestId);
    if (message.ok) pending.resolve(message.results);
    else pending.reject(new Error(message.error));
  });
  classifierWorker.addEventListener('error', (event) => {
    // A worker-level error (e.g. the script itself failed to load/parse)
    // has no requestId to route to — fail every request currently
    // waiting on it rather than leaving them hanging forever, and drop
    // the worker so the NEXT classifyBatch() call spawns a fresh one
    // instead of continuing to use one that's already broken.
    console.error('[offscreen] classifier worker error:', event.message || event);
    for (const pending of pendingWorkerRequests.values()) {
      pending.reject(new Error(`classifier worker error: ${event.message || 'unknown'}`));
    }
    pendingWorkerRequests.clear();
    classifierWorker = null;
  });
  return classifierWorker;
}

// Sends the whole batch of already-translated/pooled texts to the worker
// in ONE message (not one per segment — keeps message-passing overhead
// low) and resolves with the raw per-text classifier output ({labels,
// scores, sequence} each, same shape the classifier() call used to
// return directly). requestId lets multiple concurrent classifyBatch()
// calls (this document's CLASSIFY_TEXT handler runs a fresh async IIFE
// per incoming message, so overlapping calls are possible) each get
// routed their own response correctly, even though the worker itself
// still processes one batch at a time internally.
function classifyBatch(texts, candidateLabels) {
  return new Promise((resolve, reject) => {
    const requestId = ++workerRequestCounter;
    pendingWorkerRequests.set(requestId, { resolve, reject });
    getClassifierWorker().postMessage({ type: 'CLASSIFY_BATCH', requestId, texts, candidateLabels });
  });
}

// ---------- Chrome built-in Translator / LanguageDetector ----------

function hasBuiltInTranslationApis() {
  return typeof self.Translator !== 'undefined' && typeof self.LanguageDetector !== 'undefined';
}

// create() only starts a model download when there's a transient user
// gesture on the call stack, and this offscreen document is opened from
// content.js at document_idle — never in response to a click — so it can
// never provide one itself. popup.js runs in an extension page that DOES
// get real clicks, and shares this extension's chrome-extension:// origin
// (same as this offscreen document), so a download it triggers there is
// available here too, immediately. This just needs to know WHAT to
// download: whenever getLanguageDetector()/getChromeTranslator() below hit
// the no-gesture wall, they record what was needed so the popup can list
// it and offer a one-click fix — and background.js also lights up the
// toolbar icon's own badge from that same record (improvements.txt root
// cause O / P37), so the notification isn't only visible on-page.
//
// That recording does NOT happen via chrome.storage.local directly from
// here: offscreen documents turn out to have a much narrower extension-API
// surface than other extension pages (chrome.runtime messaging works, as
// proven by ENSURE_OFFSCREEN/CLASSIFY_TEXT elsewhere in this file, but
// chrome.storage.local reads as undefined here — confirmed by two rounds
// of user bug reports, not just theorized). background.js is a normal
// service worker and does have full chrome.storage access, so these relay
// through it via the same runtime-messaging pattern already used
// elsewhere, instead of touching chrome.storage from this document.
async function markTranslationGestureNeeded({ languageDetector, sourceLanguage } = {}) {
  try {
    await chrome.runtime.sendMessage({
      target: 'background',
      type: 'MARK_TRANSLATION_PENDING',
      payload: { languageDetector, sourceLanguage }
    });
  } catch (err) {
    // Bookkeeping only, for the popup's benefit — must never block the
    // actual translation attempt that's about to fail anyway.
    console.warn('[offscreen] could not record pending translation download (non-fatal):', err);
  }
}

async function clearTranslationGestureNeeded({ languageDetector, sourceLanguage } = {}) {
  try {
    await chrome.runtime.sendMessage({
      target: 'background',
      type: 'CLEAR_TRANSLATION_PENDING',
      payload: { languageDetector, sourceLanguage }
    });
  } catch (err) {
    console.warn('[offscreen] could not clear pending translation download (non-fatal):', err);
  }
}

let languageDetectorPromise = null;
async function getLanguageDetector() {
  if (!languageDetectorPromise) {
    languageDetectorPromise = (async () => {
      const availability = await self.LanguageDetector.availability();
      console.log('[offscreen:lang-detect] availability:', availability);
      if (availability === 'unavailable') throw new Error('LanguageDetector unavailable on this device/Chrome version');
      if (availability === 'downloadable' || availability === 'downloading') {
        await markTranslationGestureNeeded({ languageDetector: true });
        // Don't cache this failure like the 'unavailable' case below —
        // it's retryable as soon as the popup's gesture starts the
        // download, and this offscreen document isn't torn down on any
        // schedule (see background.js), so without this reset it would
        // stay stuck on this rejection indefinitely.
        languageDetectorPromise = null;
        throw new Error(
          'LanguageDetector model is not downloaded yet — click the extension toolbar icon to enable on-device translation'
        );
      }
      await clearTranslationGestureNeeded({ languageDetector: true });
      return self.LanguageDetector.create({
        monitor(m) {
          m.addEventListener('downloadprogress', (e) => {
            console.log(`[offscreen:lang-detect] downloading: ${Math.floor(e.loaded * 100)}%`);
          });
        }
      });
    })();
  }
  return languageDetectorPromise;
}

async function detectLanguage(text) {
  const detector = await getLanguageDetector();
  const results = await detector.detect(text);
  const top = results && results[0];
  console.log('[offscreen:lang-detect]', JSON.stringify(text).slice(0, 60), '->', top);
  return top ? top.detectedLanguage : 'und';
}

const chromeTranslators = new Map(); // sourceLanguage -> Promise<Translator>
async function getChromeTranslator(sourceLanguage) {
  if (!chromeTranslators.has(sourceLanguage)) {
    chromeTranslators.set(
      sourceLanguage,
      (async () => {
        const availability = await self.Translator.availability({ sourceLanguage, targetLanguage: 'en' });
        console.log(`[offscreen:translate] availability for ${sourceLanguage}->en:`, availability);
        if (availability === 'unavailable') {
          throw new Error(`Translator unavailable for ${sourceLanguage}->en`);
        }
        if (availability === 'downloadable' || availability === 'downloading') {
          // Same reasoning as LanguageDetector above: without a user
          // gesture, create() can't kick off the download and would just
          // throw NotAllowedError. Record it for the popup and make this
          // entry retryable (see getLanguageDetector's comment) instead of
          // caching the failure forever.
          await markTranslationGestureNeeded({ sourceLanguage });
          chromeTranslators.delete(sourceLanguage);
          throw new Error(
            `Translator for ${sourceLanguage}->en is not downloaded yet — click the extension toolbar icon to enable on-device translation`
          );
        }
        await clearTranslationGestureNeeded({ sourceLanguage });
        return self.Translator.create({
          sourceLanguage,
          targetLanguage: 'en',
          monitor(m) {
            m.addEventListener('downloadprogress', (e) => {
              console.log(`[offscreen:translate] downloading ${sourceLanguage}->en: ${Math.floor(e.loaded * 100)}%`);
            });
          }
        });
      })()
    );
  }
  return chromeTranslators.get(sourceLanguage);
}

// Guards against garbage-in/garbage-out: a degenerate translation (empty,
// or wildly shorter/longer than the source) would otherwise get fed
// straight to the classifier as if it were legitimate English text.
function isDegenerateTranslation(original, translated) {
  if (!translated || !translated.trim()) return true;
  const ratio = translated.length / Math.max(original.length, 1);
  return ratio < 0.3 || ratio > 3;
}

// Each translation path returns { text, path } instead of just text — path
// is a confidence signal content.js reads (improvements.txt P13a): 'none'
// (already English, nothing to translate) or 'builtin' (Chrome's on-device
// API). translateIfNeeded() below returns { text: null, path: '...' }
// instead when translation was needed but not possible — see there.
async function translateWithBuiltInApi(text) {
  let sourceLanguage = await detectLanguage(text);
  if (sourceLanguage === 'en' || sourceLanguage === 'und') {
    // We only ever get here once translateIfNeeded's looksNonEnglish()
    // pre-filter has already confirmed this text contains non-ASCII
    // content (see that function's comment, improvements.txt P25) — so
    // the detector's top guess being English/undetermined for the WHOLE
    // string doesn't mean there's nothing to translate. It means a
    // minority-language portion (e.g. a short Vietnamese prefix ahead of
    // English list items: "Thể Loại:Slice of Life, School, Romance,
    // Comedy," detected as English at 0.98 confidence) got outvoted by
    // LanguageDetector.detect(), which only reports its single best guess
    // for the entire segment (improvements.txt P24). This extension's
    // first target audience is Vietnamese speakers (see changes.txt
    // Round 9), so default the override to Vietnamese specifically
    // rather than guessing further — considering the detector's full
    // ranked candidate list instead of hardcoding 'vi' (improvements.txt
    // P26) is the more general version of this fix, deferred as
    // higher-effort/more speculative until this simpler override proves
    // insufficient in practice.
    console.log(
      `[offscreen:translate] "${text.slice(0, 60)}" has non-ASCII content but top-detected as "${sourceLanguage}" — overriding source language to "vi"`
    );
    sourceLanguage = 'vi';
  }
  const translator = await getChromeTranslator(sourceLanguage);
  const translated = await translator.translate(text);
  if (isDegenerateTranslation(text, translated)) {
    throw new Error(
      `built-in translation of "${text.slice(0, 60)}" looks degenerate ("${(translated || '').slice(0, 60)}")`
    );
  }
  console.log(`[offscreen:translate] (${sourceLanguage}->en) "${text}" -> "${translated}"`);
  return { text: translated, path: 'builtin' };
}

// Typographic punctuation that shows up constantly in ordinary English web
// copy — smart quotes, em/en dashes, ellipsis, trademark/registered/
// copyright symbols, non-breaking spaces, bullets — but says nothing
// about the text's actual language. Treating any of these as "non-English"
// was a real bug (improvements.txt root cause P / P40): a purely-English segment
// like "Join the hottest online casino today and claim your $500 wel[come
// bonus...]" got misdetected as needing translation purely because of one
// of these characters somewhere past this log line's 60-char preview, and
// then had its source language forcibly overridden to Vietnamese
// (translateWithBuiltInApi's override above) — feeding genuinely English
// ad copy through a vi->en translator for no reason, which can degrade or
// garble text that didn't need translating at all. Stripped out before the
// actual non-ASCII test, so only real non-Latin/diacritic content counts.
const NON_LANGUAGE_PUNCTUATION = /[‘’“”–—…™®© •·]/g;

function looksNonEnglish(text) {
  return /[^\x00-\x7F]/.test(text.replace(NON_LANGUAGE_PUNCTUATION, ''));
}

// ---------- orchestrator ----------

// Returns { text, path }. text is null when translation was needed but
// isn't currently possible — the caller (the message handler below) skips
// that segment entirely (doesn't classify it untranslated, doesn't fall
// back to a worse local model — see this file's top-of-file comment,
// improvements.txt root cause O) and counts it toward untranslatableCount,
// which content.js surfaces to the user.
async function translateIfNeeded(text) {
  // Shared pre-filter (improvements.txt P25): skip language detection AND
  // translation entirely for pure-ASCII text.
  if (!looksNonEnglish(text)) return { text, path: 'none' };

  if (!hasBuiltInTranslationApis()) {
    console.warn(
      '[offscreen] built-in Translator/LanguageDetector API not present on this Chrome — cannot translate this segment, skipping it'
    );
    return { text: null, path: 'unsupported' };
  }
  try {
    return await translateWithBuiltInApi(text);
  } catch (err) {
    console.warn(
      '[offscreen] built-in translation unavailable (model not downloaded yet, or a runtime error) — skipping this segment:',
      err
    );
    return { text: null, path: 'unavailable' };
  }
}

// ---------- message handling ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen' || message.type !== 'CLASSIFY_TEXT') return;

  (async () => {
    try {
      const segments = (message.payload && message.payload.segments) || [];
      if (segments.length === 0) {
        sendResponse({ ok: true, results: [], untranslatableCount: 0 });
        return;
      }

      console.log(`[offscreen] classifying ${segments.length} segment(s)…`);

      const translated = [];
      let untranslatableCount = 0;
      for (const raw of segments) {
        const original = (raw || '').slice(0, 500);
        if (!original.trim()) continue;
        const { text, path } = await translateIfNeeded(original);
        if (text === null) {
          untranslatableCount++;
          continue;
        }
        translated.push({ text, path });
      }
      if (untranslatableCount > 0) {
        console.log(
          `[offscreen] ${untranslatableCount} segment(s) needed translation but the built-in API couldn't provide it — skipped, not classified`
        );
      }

      // P31/P32: pool short (post-translation) segments together, or drop
      // them if pooling still leaves them under the hard floor — see
      // poolShortSegments()'s own comment.
      const pooled = poolShortSegments(translated);
      if (pooled.length !== translated.length) {
        console.log(
          `[offscreen] pooled/dropped short segments: ${translated.length} translated -> ${pooled.length} to classify`
        );
      }

      // One message to the worker for the whole batch (not one per
      // segment) — see classifyBatch()'s own comment. Metadata
      // (translationPath/pooled) is attached HERE, not in the worker,
      // which only ever sees plain text + candidate labels.
      const rawResults = pooled.length > 0 ? await classifyBatch(pooled.map((item) => item.text), CANDIDATE_LABELS) : [];
      const results = rawResults.map((r, i) => {
        r.translationPath = pooled[i].path; // P13a — read by content.js as a confidence signal
        if (pooled[i].pooled) r.pooled = true; // P31 — read by content.js as a second, distinct confidence caveat
        return r;
      });
      console.log('[offscreen] segment results:', results);
      sendResponse({ ok: true, results, untranslatableCount });
    } catch (err) {
      console.error('[offscreen] classification error:', err);
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  return true;
});
