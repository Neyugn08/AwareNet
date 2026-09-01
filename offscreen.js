// offscreen.js — translation + classification.
//
// Translation now prefers Chrome's built-in, on-device Translator API
// (plus LanguageDetector to figure out each segment's source language),
// since it needs no extra model download of our own and should translate
// Vietnamese noticeably better than the small OPUS-MT model we tried
// first. That local model (Xenova/opus-mt-mul-en) is kept as an automatic
// fallback for Chrome versions where the built-in API isn't available —
// only loaded if actually needed, so it costs nothing when the built-in
// API works.
//
// Availability of self.Translator / self.LanguageDetector varies by
// Chrome version and rollout stage. Everything below feature-detects
// first and logs clearly which path actually ran, since silent fallbacks
// here would just create the same "why isn't this working" confusion as
// last time.

import { pipeline, env } from './libs/transformers.web.min.js';

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('libs/ort-wasm/');

const CLASSIFIER_MODEL_ID = 'Xenova/bart-large-mnli'; // well-calibrated English-only zero-shot model
const LOCAL_TRANSLATION_MODEL_ID = 'Xenova/opus-mt-mul-en'; // fallback only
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

function makeProgressLogger(label) {
  const lastLoggedPct = {};
  return (data) => {
    if (data.status === 'initiate') {
      console.log(`[offscreen:${label}] starting download: ${data.file}`);
    } else if (data.status === 'progress') {
      const pct = Math.floor(data.progress || 0);
      const key = data.file || data.name;
      const bucket = Math.floor(pct / 10) * 10;
      if (lastLoggedPct[key] !== bucket) {
        lastLoggedPct[key] = bucket;
        const loadedMB = data.loaded ? (data.loaded / 1e6).toFixed(1) : '?';
        const totalMB = data.total ? (data.total / 1e6).toFixed(1) : '?';
        console.log(`[offscreen:${label}] ${data.file}: ${pct}% (${loadedMB}MB / ${totalMB}MB)`);
      }
    } else if (data.status === 'done') {
      console.log(`[offscreen:${label}] finished: ${data.file}`);
    } else if (data.status === 'ready') {
      console.log(`[offscreen:${label}] model ready`);
    }
  };
}

// ---------- classifier (unchanged from last round) ----------

let classifierPromise = null;
function getClassifier() {
  if (!classifierPromise) {
    console.log('[offscreen] loading classifier model…');
    classifierPromise = pipeline('zero-shot-classification', CLASSIFIER_MODEL_ID, {
      dtype: 'q8',
      progress_callback: makeProgressLogger('classifier')
    });
  }
  return classifierPromise;
}

// ---------- Chrome built-in Translator / LanguageDetector (preferred) ----------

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
// it and offer a one-click fix.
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
// is a confidence signal content.js surfaces on the badge (improvements.txt
// P13a): 'none' (already English, nothing to translate), 'builtin' (Chrome's
// on-device API — the trusted path), 'local' (small opus-mt fallback model —
// documented as lower quality, and shown to sometimes produce
// length-preserving but semantically garbled output), or 'original' (every
// translation attempt failed/looked degenerate; still non-English text was
// classified as-is).
async function translateWithBuiltInApi(text) {
  const sourceLanguage = await detectLanguage(text);
  if (sourceLanguage === 'en' || sourceLanguage === 'und') return { text, path: 'none' };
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

// ---------- local model translator (fallback only) ----------

let localTranslatorPromise = null;
function getLocalTranslator() {
  if (!localTranslatorPromise) {
    console.log('[offscreen:local-translate] loading fallback translation model…');
    localTranslatorPromise = pipeline('translation', LOCAL_TRANSLATION_MODEL_ID, {
      dtype: 'q8',
      // opus-mt-mul-en ties its encoder/decoder embedding weights
      // (model.shared.weight). At the default 'all' optimization level,
      // onnxruntime-web's graph optimizer rewrites that tied weight's
      // DequantizeLinear+MatMul into a fused MatMulNBits op and expects a
      // per-output scale tensor this q8 export doesn't carry, so session
      // creation fails with "Missing required scale ... TransposeDQWeights
      // ForMatMulNBits". Disabling graph optimization skips that fusion
      // pass entirely, so the model loads as exported (a known
      // transformers.js/onnxruntime-web interaction, not specific to this
      // extension — see huggingface/transformers.js#1707).
      session_options: { graphOptimizationLevel: 'disabled' },
      progress_callback: makeProgressLogger('local-translate')
    });
  }
  return localTranslatorPromise;
}

function looksNonEnglish(text) {
  return /[^\x00-\x7F]/.test(text);
}

async function translateWithLocalModel(text) {
  if (!looksNonEnglish(text)) return { text, path: 'none' };
  const translator = await getLocalTranslator();
  const output = await translator(text);
  const translated = output && output[0] && output[0].translation_text;
  if (!isDegenerateTranslation(text, translated)) {
    console.log(`[offscreen:local-translate] "${text}" -> "${translated}"`);
    return { text: translated, path: 'local' };
  }
  console.warn('[offscreen:local-translate] returned empty/degenerate output, using original text');
  return { text, path: 'original' };
}

// ---------- orchestrator ----------

async function translateIfNeeded(text) {
  if (hasBuiltInTranslationApis()) {
    try {
      return await translateWithBuiltInApi(text);
    } catch (err) {
      console.warn('[offscreen] built-in Translator API failed, falling back to local model:', err);
    }
  } else {
    console.log('[offscreen] built-in Translator/LanguageDetector API not present on this Chrome — using local model fallback');
  }
  try {
    return await translateWithLocalModel(text);
  } catch (err) {
    console.warn('[offscreen] local model translation also failed, classifying original text:', err);
    return { text, path: 'original' };
  }
}

// ---------- message handling ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen' || message.type !== 'CLASSIFY_TEXT') return;

  (async () => {
    try {
      const segments = (message.payload && message.payload.segments) || [];
      if (segments.length === 0) {
        sendResponse({ ok: true, results: [] });
        return;
      }

      const classifier = await getClassifier();
      console.log(`[offscreen] classifying ${segments.length} segment(s)…`);
      const results = [];
      for (const raw of segments) {
        const original = (raw || '').slice(0, 500);
        if (!original.trim()) continue;
        const { text: textForClassification, path: translationPath } = await translateIfNeeded(original);
        // multi_label: true — see the NEUTRAL_LABEL comment above for why
        // this isn't multi_label: false despite there being 3 labels now.
        const r = await classifier(textForClassification, CANDIDATE_LABELS, { multi_label: true });
        r.translationPath = translationPath; // P13a — read by content.js as a confidence signal
        results.push(r);
      }
      console.log('[offscreen] segment results:', results);
      sendResponse({ ok: true, results });
    } catch (err) {
      console.error('[offscreen] classification error:', err);
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  return true;
});
