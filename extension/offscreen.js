// offscreen.js — translation + classification orchestrator.
// Translation uses ONLY Chrome's built-in Translator API (+ LanguageDetector for the source
// language). A local fallback model (opus-mt-mul-en) was removed (P38, root cause O): heavy, lower
// quality, and it masked the "enable on-device translation" problem. A segment that needs
// translation the built-in API cannot do right now is SKIPPED, not classified untranslated, and
// counted in untranslatableCount, which content.js and the toolbar badge surface. Everything
// feature-detects and logs which path ran.

// The classifier runs in a dedicated Worker (classifier-worker.js, P108) so a slow forward pass
// cannot starve this document's messaging; classifyBatch() is the only interface to it. It's a
// fine-tuned 3-way softmax classifier (Initiative 1), not zero-shot NLI, so there are no
// candidate labels to pass in — the worker returns the model's own fixed label set directly.

// Must match MIN_SEGMENT_WORDS in content.js: that filter only sees PRE-translation length, and
// translation can shrink text below it (P30). Final floor after pooling.
const MIN_POST_TRANSLATION_WORDS = 4;
// Segments below this are pooled with neighbors (P31); above the floor because root cause A's
// unreliability extends beyond the literal floor.
const SHORT_SEGMENT_WORD_THRESHOLD = 8;
// Word cap for a pooled segment. Placeholder: clean margins were seen around 28-36 words, but
// 15-25-word text is not uniformly reliable either (root cause M).
const MAX_POOLED_SEGMENT_WORDS = 40;

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

// Pooled path: 'builtin' if any part was translated, else 'none' (the 'local'/'original' paths
// no longer exist).
function pooledTranslationPath(paths) {
  return paths.includes('builtin') ? 'builtin' : 'none';
}

// Pools adjacent short segments up to MAX_POOLED_SEGMENT_WORDS instead of classifying each alone
// or dropping it (P31, P32). Runs post-translation because translation can shrink a segment below
// the reliable range (root cause L). Input keeps extractSegments() order.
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
    // Still under the floor after pooling everything available: drop it. (P32)
    bucket = null;
  }

  for (const item of translated) {
    const words = wordCount(item.text);
    if (words >= SHORT_SEGMENT_WORD_THRESHOLD) {
      // Long enough to stand alone: flush the bucket first so it never absorbs unrelated short ones.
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

// ---------- classifier worker ----------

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
    // A worker-level error has no requestId: fail all pending requests and drop the worker so the
    // next call spawns a fresh one.
    console.error('[offscreen] classifier worker error:', event.message || event);
    for (const pending of pendingWorkerRequests.values()) {
      pending.reject(new Error(`classifier worker error: ${event.message || 'unknown'}`));
    }
    pendingWorkerRequests.clear();
    classifierWorker = null;
  });
  return classifierWorker;
}

// Sends the whole batch in ONE message; requestId routes each concurrent call's response (the
// CLASSIFY_TEXT handler runs one async IIFE per message).
function classifyBatch(texts) {
  return new Promise((resolve, reject) => {
    const requestId = ++workerRequestCounter;
    pendingWorkerRequests.set(requestId, { resolve, reject });
    getClassifierWorker().postMessage({ type: 'CLASSIFY_BATCH', requestId, texts });
  });
}

// ---------- Chrome built-in Translator / LanguageDetector ----------

function hasBuiltInTranslationApis() {
  return typeof self.Translator !== 'undefined' && typeof self.LanguageDetector !== 'undefined';
}

// Translator/LanguageDetector create() only downloads a model with a user gesture, which this
// offscreen document never has; popup.js (same origin) does, so a download it triggers is usable
// here. This records WHAT is needed — via background.js, since offscreen documents lack
// chrome.storage.local — so the popup can list it and the toolbar icon can light up (root cause O).
async function markTranslationGestureNeeded({ languageDetector, sourceLanguage } = {}) {
  try {
    await chrome.runtime.sendMessage({
      target: 'background',
      type: 'MARK_TRANSLATION_PENDING',
      payload: { languageDetector, sourceLanguage }
    });
  } catch (err) {
    // Bookkeeping only; must never block the translation attempt.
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

// The only failure the popup can fix (its Enable button downloads the model). Every other failure
// (language unsupported, degenerate output, runtime error) leaves nothing in the popup, so the badge
// must not send the user there (R144).
function needsDownloadError(message) {
  const err = new Error(message);
  err.needsDownload = true;
  return err;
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
        // Not cached (unlike 'unavailable'): retryable once the popup's gesture starts the download; this
        // document is never torn down on a schedule.
        languageDetectorPromise = null;
        throw needsDownloadError(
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
          // Same as LanguageDetector: without a user gesture create() cannot download. Record it for the
          // popup and keep the entry retryable.
          await markTranslationGestureNeeded({ sourceLanguage });
          chromeTranslators.delete(sourceLanguage);
          throw needsDownloadError(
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

// Guards against a degenerate translation (empty, or <0.3x / >3x the source length) reaching the
// classifier as if it were real English. (P7)
function isDegenerateTranslation(original, translated) {
  if (!translated || !translated.trim()) return true;
  const ratio = translated.length / Math.max(original.length, 1);
  return ratio < 0.3 || ratio > 3;
}

// Returns { text, path }: 'none' (already English) or 'builtin'. translateIfNeeded() returns
// text:null when translation was needed but impossible.
async function translateWithBuiltInApi(text) {
  let sourceLanguage = await detectLanguage(text);
  if (sourceLanguage === 'en' || sourceLanguage === 'und') {
    // Only reached after looksNonEnglish() found non-ASCII content, so a top guess of English/
    // undetermined means a minority-language portion (a Vietnamese prefix before English list items,
    // detected as English at 0.98) was outvoted — detect() reports one guess per string (P24). The
    // override defaults to Vietnamese, the first target audience; using the detector's full ranked list
    // instead is P26, deferred.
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

// Only a non-ASCII LETTER (or combining mark: NFD Vietnamese) says the text may not be English.
// Symbols and punctuation (smart quotes, dashes, £ € ¥, ™, bullets, emoji) say nothing about
// language; treating them as non-English sent English copy through the vi->en translator (P40,
// root cause P; widened from a punctuation list to letters in R144: "£10" and emoji did it too).
const NON_ASCII_LETTER = /(?![A-Za-z])[\p{L}\p{M}]/u;

function looksNonEnglish(text) {
  return NON_ASCII_LETTER.test(text);
}

// ---------- orchestrator ----------

// Returns { text, path }. text is null when translation was needed but is not currently
// possible; the caller skips the segment (no untranslated classification, no worse fallback) and
// counts it in untranslatableCount.
async function translateIfNeeded(text) {
  // Pre-filter (P25): skip detection AND translation for pure-ASCII text.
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
    return { text: null, path: err && err.needsDownload ? 'needs-download' : 'unavailable' };
  }
}

// ---------- message handling ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen' || message.type !== 'CLASSIFY_TEXT') return;

  (async () => {
    try {
      const segments = (message.payload && message.payload.segments) || [];
      if (segments.length === 0) {
        sendResponse({ ok: true, results: [], untranslatableCount: 0, uncheckedCount: 0 });
        return;
      }

      console.log(`[offscreen] classifying ${segments.length} segment(s)…`);

      const translated = [];
      // untranslatableCount: fixable from the popup (model not downloaded). uncheckedCount: anything
      // else (R144). Both are skipped, never classified untranslated.
      let untranslatableCount = 0;
      let uncheckedCount = 0;
      for (const raw of segments) {
        const original = (raw || '').slice(0, 500);
        if (!original.trim()) continue;
        const { text, path } = await translateIfNeeded(original);
        if (text === null) {
          if (path === 'needs-download') untranslatableCount++;
          else uncheckedCount++;
          continue;
        }
        translated.push({ text, path });
      }
      if (untranslatableCount + uncheckedCount > 0) {
        console.log(
          `[offscreen] skipped, not classified: ${untranslatableCount} segment(s) waiting for a translation model download, ${uncheckedCount} that could not be translated (unsupported language or failed translation)`
        );
      }

      // Pool short post-translation segments, or drop them if still under the floor. (P31, P32)
      const pooled = poolShortSegments(translated);
      if (pooled.length !== translated.length) {
        console.log(
          `[offscreen] pooled/dropped short segments: ${translated.length} translated -> ${pooled.length} to classify`
        );
      }

      // One message to the worker for the whole batch. translationPath/pooled metadata is attached
      // here; the worker only sees plain text.
      const rawResults = pooled.length > 0 ? await classifyBatch(pooled.map((item) => item.text)) : [];
      const results = rawResults.map((r, i) => {
        r.translationPath = pooled[i].path; // P13a — read by content.js as a confidence signal
        if (pooled[i].pooled) r.pooled = true; // P31 — read by content.js as a second, distinct confidence caveat
        return r;
      });
      console.log('[offscreen] segment results:', results);
      sendResponse({ ok: true, results, untranslatableCount, uncheckedCount });
    } catch (err) {
      console.error('[offscreen] classification error:', err);
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  return true;
});
