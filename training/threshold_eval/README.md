# threshold_eval — check the text-classifier thresholds against labeled data

```bash
cd training/collector && npm install     # once (Playwright + Chromium)
node training/threshold_eval/evaluate.js # from the repo root; ~90 s
```

Writes `out/report.md` (human-readable, every misclassified row listed) and `out/results.json`
(per-row scores and decisions, every sweep point). `out/` is gitignored.

Options: `--hub` (load the model from the Hugging Face Hub instead of
`training/checkpoints/run13_smooth_onnx`; identical scores, checked 2026-09-26), `--no-val` (seed
only, ~25 s), `--resplit` / `--include-synthetic` (recompute the split as a NEW train.py run would
make it, without / with synthetic data — not run13's).
`--model-dir <dir>` scores any export_onnx.py output (e.g. `training/checkpoints/run17_r90_onnx`);
`--val-file <jsonl>` scores that file instead of run13's split. Non-default runs write
`out/report.<model>.<valfile>.md` / `results...json`.
`THRESHOLD_EVAL_DEBUG=1` logs every file the page requests.

## What it measures

- **Model:** the production int8 ONNX run in headless Chromium through the extension's own
  `libs/transformers.web.min.js`, with the same `pipeline()` options as `classifier-worker.js` and
  its call-time `CLASSIFY_OPTIONS` (read from the worker source; full softmax, P140).
- **Decisions:** the real `extension/content.js` (`gamblingReadingOf`, `segmentQualifies`,
  `decideTextFlag`; a segment scores 1 − P(non_gambling), P141) with a stubbed `chrome`; only its
  three threshold `const`s are rewritten to `let` so the sweep can change them. Fails loudly if
  those declarations or `CLASSIFY_OPTIONS` move.
- **One mode:** what the extension does now. The R86 run also compared the pre-P140 winner-only
  output and a P141 preview; those numbers are kept in docs/improvements.txt 1.1.
- **Data:** `training/data/seed.jsonl` (held out, 60 rows) and run13_smooth's validation split
  (456 rows), membership frozen in `training/data/run13_val_split.json` and scored against each
  row's CURRENT label (`dump_val.py`). Frozen since the R90 relabel: recomputing the split on the
  relabeled data moves 79 rows, some of which run13 trained on.
  Verified exact: fp32 run13_smooth scores f1_macro 0.6886564572849027 on it, run13's recorded
  best_metric. Val picked the best epoch, so it is slightly optimistic.
- **Unit:** each row is ONE segment. "qualifies" = counts toward the 2-segment page rule; "solo" =
  flags a page on its own. Page-level behavior (several segments, pooling, translation) is not
  measured here.
