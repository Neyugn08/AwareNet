// classifier-worker.js — runs the zero-shot classifier (bart-large-mnli, q8) in a dedicated Worker
// spawned by offscreen.js (P108, root cause YY). The forward pass is CPU-bound WASM without
// SharedArrayBuffer threading (no COOP/COEP), so it blocked whichever thread ran it, and a "popup
// intermittently doesn't open" report tracked page loads. Scoped to the classifier only:
// translation stays in offscreen.js (its API availability inside a Worker is unverified, and it
// is cheap). No chrome.* here: dedicated Workers get no `chrome` namespace, so the wasm path is
// resolved from this script's own URL.

import { pipeline, env } from './libs/transformers.web.min.js';

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL('libs/ort-wasm/', self.location.href).href;

const CLASSIFIER_MODEL_ID = 'Xenova/bart-large-mnli'; // must match offscreen.js's own comment on why this model

// Model-download progress logger; output appears in this worker's console (chrome://extensions
// > Inspect views, or the DevTools Workers panel).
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

// Protocol with offscreen.js: { type: 'CLASSIFY_BATCH', requestId, texts, candidateLabels } in;
// { type: 'CLASSIFY_BATCH_RESULT', requestId, ok, results | error } out. requestId only routes
// responses; batches are processed one at a time.
self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || message.type !== 'CLASSIFY_BATCH') return;
  const { requestId, texts, candidateLabels } = message;

  (async () => {
    try {
      const classifier = await getClassifier();
      const results = [];
      for (const text of texts) {
        // multi_label: true — see offscreen.js NEUTRAL_LABEL.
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
