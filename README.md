# AwareNet

A Manifest V3 Chrome extension that detects gambling-related content, gambling ads and
canvas-rendered social casino games on web pages. Everything runs on-device; nothing leaves the
browser (the model weights are downloaded once from the Hugging Face Hub and cached).

- **Page text** is classified by a fine-tuned distilbert model (Transformers.js, ONNX/int8, in a
  Worker) into gambling_operator / non_gambling / social_casino. Non-English text is translated
  first with Chrome's built-in on-device Translator.
- **Gambling ads** (images, iframes, ad slots, click-trap overlays) are found by pattern matching and
  removed — leaf elements deleted, popup overlays hidden.
- **Social casino games** rendered in `<canvas>` (e.g. Facebook Instant Games) are detected from DOM
  attributes and from page identity (hostname/title) + a game-sized canvas, including inside iframes.
- **Redirect hijacks** (a click anywhere sends the tab to a gambling site) are reverted or closed;
  a site counts as gambling by its hostname (keywords, known operator domains, brand shapes).
- A badge stack (bottom-right) reports what was found; each badge can be closed, and a site can be
  dismissed ("Không phải nội dung cờ bạc? Đừng kiểm tra trang này nữa").
- **Explanation, not blocking:** a flagged badge's question ("Trang này có thể đang thao túng bạn
  thế nào?") opens a panel with what triggered it and one of 15 sourced cards on how the house
  manipulates players (series, "you can do something" line, "Xem thêm" for the evidence).
- A counts-only exposure log per site (flagged visits, visible time, removed ads) is shown in the
  toolbar popup. A per-site risk *score* is computed in shadow mode (console log only; no UI yet).

First audience is Vietnamese speakers; the UI is bilingual (a first-run page picks Vietnamese or
English; console logs stay English).

## Docs

- `docs/architecture.txt` — how everything works: components, message flow, pipelines, constants.
- `docs/improvements.txt` — why it is this way, reverted ideas, known risks. Read before changing
  detection logic.
- `docs/changes.txt` — chronological change log (append a round for every change).
- `docs/new_feature_plan.txt` — unbuilt work (risk scoring, canvas layers) and the classifier's status.
- `docs/classifier_training_pipeline.txt` — the fine-tuned classifier's data/training/export/
  integration design, and its known limitations.
- `docs/label_policy.txt` — the rules training rows are labeled by (decided 2026-09-27, revised 2026-09-29).
- `docs/edu_intervention_proposal.txt` — the educational layer: evidence, copy rules, what is built
  (explainer panel + cards) and the planned tiers.
- `docs/testing.md` — automated suites and the manual protocol.
- `training/hijack_eval/README.md` — how the redirect matcher is evaluated (Tranco top sites).

## Install (load unpacked)

1. Keep this folder somewhere permanent (Chrome loads the extension from these files).
2. `chrome://extensions` -> enable **Developer mode** -> **Load unpacked** -> select the `extension/`
   folder (not the repo root — `training/` sits outside it on purpose, see Layout below).
3. Logs: the page's own DevTools console (scan logs, per-segment results); `chrome://extensions` ->
   **service worker** (background: hijack revert, translation bookkeeping); **offscreen.html**
   (translation + classify logs; the classifier's own model-loading logs are in that document's
   DevTools **Workers** panel).

The model (~67MB, int8) downloads from the Hugging Face Hub on first use, so the first
classification is slow; the browser caches it after that. Chrome's on-device translation models
need one click: use the toolbar popup's **Enable** button (the toolbar icon shows "!" while
something is pending).

## Try it

```bash
cd test-pages && python3 -m http.server 8000
```
- `http://localhost:8000/test-gambling-ad.html` — expect a flag
- `http://localhost:8000/test-social-casino.html` — expect a flag
- `http://localhost:8000/test-safe-control.html` — expect "no gambling content detected"

## Tests

```bash
cd training/collector && npm install   # once
node tests/run-all.js                  # from the repo root
```
See `docs/testing.md`.

## Layout

`extension/` is what Chrome loads (Load unpacked points here): `content.js` page logic (full
pipeline in the top frame, canvas-game detection only in iframes) · `background.js` service worker
· `offscreen.js` + `classifier-worker.js` translation and classification · `popup.*` toolbar popup ·
`welcome.*` first-run language picker · `i18n.js` strings · `libs/` vendored Transformers.js / ONNX
wasm (patched, see `offscreen.html`).

Everything else lives outside `extension/` deliberately, so it never bloats what Chrome has to scan
on every reload: `test-pages/` fixtures · `tests/` automated suites · `training/` data-collection,
labeling, fine-tuning and threshold-evaluation tools (can grow to multiple GB — a Python venv,
model checkpoints — which is exactly why it's not inside `extension/`).

## Known limitations

- The classifier is measured on labeled text segments (a frozen test set of sites it never saw),
  but whole-page flagging is not: one short money- or game-flavored segment can still flag a page.
- Ad removal is irreversible for leaf elements; cluster inference (one ad implies its neighbours)
  and overlay hiding are the biggest false-positive risks.
- Canvas-game detection can flag a casino-titled page that has a game-shaped non-game canvas, and
  labels real-money casinos "social casino".
- Redirect protection is gambling-specific and shows a brief flash before reverting.
- See `docs/improvements.txt` section 5 for the full list.

## License

Copyright (C) 2026 Neyugn08.

AwareNet is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, version 3 or (at your
option) any later version. It is distributed WITHOUT ANY WARRANTY; see [LICENSE](LICENSE).

Versions released before the switch to GPL-3.0 (January 2027) were published under the MIT License.
Third-party components keep their own licenses: see [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
