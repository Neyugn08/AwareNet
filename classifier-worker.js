// classifier-worker.js — 2026-09-11, in response to a real, specific user
// report: the toolbar popup intermittently failed to open at all, tracking
// PAGE LOAD/RELOAD rather than elapsed time (worked on one site, stopped
// working after navigating+reloading on another, came back "after some
// clicks/time" on the first). Leading theory (see improvements.txt root
// cause YY's updated note): popup.html, offscreen.html, and the background
// service worker are typically hosted in the SAME per-extension process in
// Chrome's MV3 architecture, and classifier() — bart-large-mnli, a real
// zero-shot NLI forward pass per candidate label — is a genuinely CPU-bound
// WASM computation that this project's own manifest doesn't set up for
// SharedArrayBuffer-based multi-threading (no COOP/COEP headers), so it
// most likely blocks whichever JS thread calls it, synchronously, for the
// duration of that inference. Running here, in a dedicated Worker spawned
// from offscreen.js, gives that computation its OWN OS thread — it can no
// longer directly hold up whatever thread the popup document needs to
// paint and run its own script on, regardless of what else turns out to
// share the same process.
//
// Deliberately scoped to JUST the classifier — translation (Chrome's
// built-in Translator/LanguageDetector APIs) stays in offscreen.js
// unchanged. Two independent reasons: (1) those APIs' availability inside
// a Worker context specifically was not something this change could verify
// without live testing, so moving them was a real, unquantified risk; (2)
// translation is comparatively cheap (delegated to Chrome's own on-device
// implementation) — the classifier is the documented, heavy, multi-forward-
// pass cost (improvements.txt root cause VV/I). Moving only the confirmed-
// expensive part keeps this a narrow, low-risk change with a clear
// mechanism, not a full pipeline rewrite.
//
// No chrome.* APIs used here on purpose: dedicated Workers spawned from an
// extension page do NOT get the `chrome` namespace injected into their
// global scope (only documents and the extension service worker do) — the
// wasm path below is computed via plain URL resolution relative to this
// worker's own script location instead, which works without it.

import { pipeline, env } from './libs/transformers.web.min.js';

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL('libs/ort-wasm/', self.location.href).href;

const CLASSIFIER_MODEL_ID = 'Xenova/bart-large-mnli'; // must match offscreen.js's own comment on why this model

// Same shape as offscreen.js's own makeProgressLogger() — duplicated, not
// shared, since a Worker and its parent document can't share a plain JS
// module-scope function without a real module dependency between them,
// and this project's established convention (see content.js/background.js's
// duplicated regexes) is to hand-duplicate small helpers across execution
// contexts rather than force an unnatural import relationship for one
// function. Logs appear in THIS worker's own console (visible via
// chrome://extensions "Inspect views" or the parent document's DevTools
// "Threads"/"Workers" panel) — a real, minor observability change from
// before, when everything logged to the offscreen document's console.
function makeProgressLogger(label) {
  const lastLoggedPct = {};
  return (data) => {
    if (data.status === 'initiate') {
      console.log(`[classifier-worker:${label}] starting download: ${data.file}`);
    } else if (data.status === 'progress') {
      const pct = Math.floor(data.progress || 0);
      const key = data.file || data.name;
      const bucket = Math.floor(pct / 10) * 10;
      if (lastLoggedPct[key] !== bucket) {
        lastLoggedPct[key] = bucket;
        const loadedMB = data.loaded ? (data.loaded / 1e6).toFixed(1) : '?';
        const totalMB = data.total ? (data.total / 1e6).toFixed(1) : '?';
        console.log(`[classifier-worker:${label}] ${data.file}: ${pct}% (${loadedMB}MB / ${totalMB}MB)`);
      }
    } else if (data.status === 'done') {
      console.log(`[classifier-worker:${label}] finished: ${data.file}`);
    } else if (data.status === 'ready') {
      console.log(`[classifier-worker:${label}] model ready`);
    }
  };
}

let classifierPromise = null;
function getClassifier() {
  if (!classifierPromise) {
    console.log('[classifier-worker] loading classifier model…');
    classifierPromise = pipeline('zero-shot-classification', CLASSIFIER_MODEL_ID, {
      dtype: 'q8',
      progress_callback: makeProgressLogger('classifier')
    });
  }
  return classifierPromise;
}

// Protocol with offscreen.js: { type: 'CLASSIFY_BATCH', requestId, texts,
// candidateLabels } in, { type: 'CLASSIFY_BATCH_RESULT', requestId, ok,
// results | error } out. requestId is round-tripped so offscreen.js can
// route a response to the right caller even with multiple concurrent
// classify requests in flight (this worker processes them one at a time,
// in the order received, same as offscreen.js's own classifier loop did
// before this change — the requestId is for ROUTING responses correctly,
// not for running requests in parallel).
self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || message.type !== 'CLASSIFY_BATCH') return;
  const { requestId, texts, candidateLabels } = message;

  (async () => {
    try {
      const classifier = await getClassifier();
      const results = [];
      for (const text of texts) {
        // multi_label: true — must match offscreen.js's own reasoning
        // (see its NEUTRAL_LABEL comment) for why this isn't multi_label:
        // false despite there being multiple labels.
        const r = await classifier(text, candidateLabels, { multi_label: true });
        results.push(r);
      }
      self.postMessage({ type: 'CLASSIFY_BATCH_RESULT', requestId, ok: true, results });
    } catch (err) {
      console.error('[classifier-worker] classification error:', err);
      self.postMessage({ type: 'CLASSIFY_BATCH_RESULT', requestId, ok: false, error: String(err) });
    }
  })();
});
