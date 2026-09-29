# threshold_eval — check the text-classifier thresholds against labeled data

```bash
cd training/collector && npm install     # once (Playwright + Chromium)
node training/threshold_eval/evaluate.js # from the repo root; scores the PRODUCTION model
```

By default it scores the live model: the Hub repo named by `CLASSIFIER_MODEL_ID` in
`extension/classifier-worker.js` (read from the source, like `CLASSIFY_OPTIONS`; R106). Writes
`out/report.md` (human-readable, every misclassified row listed) and `out/results.json` (per-row
scores and decisions, every sweep point); those plain names always mean the live model. `out/` is
gitignored.

Options:
- `--model-dir <dir>` scores a local export_onnx.py output instead (e.g.
  `training/checkpoints/run24_final_onnx`); its files are named `out/report.<model>.<valfile>.md`.
- `--val-file <jsonl>` scores that file as the second dataset (after seed.jsonl):
  - `training/data/test_set.jsonl` — **reported performance** (frozen site-level test set, never
    trained on; its labels changed in D12-D14, so compare only models scored after R107);
  - `training/data/regression_realsite_fp.jsonl` — the standing real-site false-positive check (all
    non_gambling; count the rows that flag);
  - `training/data/reference_ambiguous.jsonl` — reference only, never a performance number.
- Without `--val-file`: run13's frozen val split (`dump_val.py`; `--resplit` / `--include-synthetic`
  recompute it as a new train.py run would).
- `--no-val` seed only (~25 s). `THRESHOLD_EVAL_DEBUG=1` logs every file the page requests.

## What it measures

- **3-label classification first** (each dataset's first section): accuracy, macro and per-class
  precision/recall/F1 and a confusion matrix on the top label — the primary way to compare models
  (an operator <-> social_casino swap is an error even when the page is still flagged). Also saved as
  `threeClass` per dataset in results*.json. The binary / threshold sections follow.

- **Model:** the production int8 ONNX run in headless Chromium through the extension's own
  `libs/transformers.web.min.js`, with the same `pipeline()` options as `classifier-worker.js` and
  its call-time `CLASSIFY_OPTIONS` (read from the worker source; full softmax, P140).
- **Decisions:** the real `extension/content.js` (`gamblingReadingOf`, `segmentQualifies`,
  `decideTextFlag`; a segment scores 1 − P(non_gambling), P141) with a stubbed `chrome`; only its
  three threshold `const`s are rewritten to `let` so the sweep can change them. Fails loudly if
  those declarations or `CLASSIFY_OPTIONS` move.
- **One mode:** what the extension does now. The R86 run also compared the pre-P140 winner-only
  output and a P141 preview; those numbers are kept in docs/improvements.txt 1.1.
- **Data:** `training/data/seed.jsonl` (acceptance test, 59 rows) plus the `--val-file` set. The
  default val set is run13_smooth's frozen split (456 rows, `training/data/run13_val_split.json`,
  current labels via `dump_val.py`; verified: fp32 run13 scores its recorded f1_macro 0.6887 on it).
- **Text length:** every row is cut to 500 characters before scoring, as offscreen.js does (R100).
- **Unit:** each row is ONE segment. "qualifies" = counts toward the 2-segment page rule; "solo" =
  flags a page on its own. Page-level behavior (several segments, pooling, translation) is not
  measured here.
