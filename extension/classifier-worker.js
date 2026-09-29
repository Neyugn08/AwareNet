// classifier-worker.js — runs the fine-tuned 3-way classifier (ONNX + int8 from the HF Hub, see
// CLASSIFIER_MODEL_ID and docs/classifier_training_pipeline.txt) in a dedicated Worker
// spawned by offscreen.js (P108, root cause YY). The forward pass is CPU-bound WASM without
// SharedArrayBuffer threading (no COOP/COEP), so it blocked whichever thread ran it, and a "popup
// intermittently doesn't open" report tracked page loads. Scoped to the classifier only:
// translation stays in offscreen.js (its API availability inside a Worker is unverified, and it
// is cheap). No chrome.* here: dedicated Workers get no `chrome` namespace, so the wasm path is
// resolved from this script's own URL.

import { pipeline, env } from './libs/transformers.web.min.js';

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL('libs/ort-wasm/', self.location.href).href;

// The live model (~67MB int8): run24_final since R112 (before: run17_r90, run13_smooth; originally
// the zero-shot Xenova/bart-large-mnli). A new model goes to a NEW Hub repo and only this id changes
// (rollback = one line). training/threshold_eval/evaluate.js reads this constant to score the live
// model. See training/publish_to_hub.py and docs/classifier_training_pipeline.txt sections 6-8.
const CLASSIFIER_MODEL_ID = 'Neyugn08/awarenet-gambling-classifier-run24';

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
    // Loading options only: pipeline() ignores inference options such as top_k here (P140).
    classifierPromise = pipeline('text-classification', CLASSIFIER_MODEL_ID, {
      dtype: 'q8',
      progress_callback: makeProgressLogger('classifier')
    });
  }
  return classifierPromise;
}

// Call-time options for every classify call. top_k: null returns the full softmax over all 3 labels
// (summing to 1); the pipeline's default top_k=1 returned only the winner, so neutral read as 0 and
// a segment won by non_gambling carried no gambling score at all (P140). Passing it to pipeline()
// instead was silently ignored.
const CLASSIFY_OPTIONS = { top_k: null };

// text-classification returns [{label, score}, ...] per text (softmax, all summing to 1 with
// CLASSIFY_OPTIONS). content.js's aggregate()/decideTextFlag()/neutralScoreOf() expect the old
// zero-shot shape instead: {sequence, labels: [...], scores: [...]}. Reshape here so nothing
// downstream needs to know the pipeline type changed.
function toZeroShotShape(text, raw) {
  const sorted = [...raw].sort((a, b) => b.score - a.score);
  return {
    sequence: text,
    labels: sorted.map((r) => r.label),
    scores: sorted.map((r) => r.score)
  };
}

// Protocol with offscreen.js: { type: 'CLASSIFY_BATCH', requestId, texts } in;
// { type: 'CLASSIFY_BATCH_RESULT', requestId, ok, results | error } out. requestId only routes
// responses; batches are processed one at a time.
self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || message.type !== 'CLASSIFY_BATCH') return;
  const { requestId, texts } = message;

  (async () => {
    try {
      const classifier = await getClassifier();
      const results = [];
      for (const text of texts) {
        const raw = await classifier(text, CLASSIFY_OPTIONS);
        results.push(toZeroShotShape(text, raw));
      }
      self.postMessage({ type: 'CLASSIFY_BATCH_RESULT', requestId, ok: true, results });
    } catch (err) {
      console.error('[classifier-worker] classification error:', err);
      self.postMessage({ type: 'CLASSIFY_BATCH_RESULT', requestId, ok: false, error: String(err) });
    }
  })();
});
