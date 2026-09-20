# Digital Risk Awareness

A Manifest V3 Chrome extension that detects gambling-related content, gambling ads and
canvas-rendered social casino games on web pages. Everything runs on-device; nothing leaves the
browser (the model weights are downloaded once from the Hugging Face Hub and cached).

- **Page text** is classified by a local zero-shot model (Transformers.js + `Xenova/bart-large-mnli`,
  in a Worker). Non-English text is translated first with Chrome's built-in on-device Translator.
- **Gambling ads** (images, iframes, ad slots, click-trap overlays) are found by pattern matching and
  removed — leaf elements deleted, popup overlays hidden.
- **Social casino games** rendered in `<canvas>` (e.g. Facebook Instant Games) are detected from DOM
  attributes and from page identity (hostname/title) + a game-sized canvas, including inside iframes.
- **Redirect hijacks** (a click anywhere sends the tab to a gambling site) are reverted or closed.
- A badge stack (bottom-right) reports what was found; each badge can be closed, and a site can be
  dismissed ("Not gambling? Don't check this site again"). A counts-only exposure log per site is
  shown in the toolbar popup. There is no risk *score* and no fine-tuned model yet.

First audience is Vietnamese speakers; the UI is bilingual (a first-run page picks Vietnamese or
English; console logs stay English).

## Docs

- `docs/architecture.txt` — how everything works: components, message flow, pipelines, constants.
- `docs/improvements.txt` — why it is this way, reverted ideas, known risks. Read before changing
  detection logic.
- `docs/changes.txt` — chronological change log (append a round for every change).
- `docs/new_feature_plan.txt` — unbuilt work (fine-tuned classifier, risk scoring, canvas layers).
- `docs/testing.md` — automated suites and the manual protocol.

## Install (load unpacked)

1. Keep this folder somewhere permanent (Chrome loads the extension from these files).
2. `chrome://extensions` -> enable **Developer mode** -> **Load unpacked** -> select this folder.
3. Logs: the page's own DevTools console (scan logs, per-segment results); `chrome://extensions` ->
   **service worker** (background: hijack revert, translation bookkeeping); **offscreen.html**
   (translation + classify logs; the classifier's own model-loading logs are in that document's
   DevTools **Workers** panel).

The model (~110MB quantized) downloads on first use, so the first classification is slow.
Chrome's on-device translation models need one click: use the toolbar popup's **Enable** button
(the toolbar icon shows "!" while something is pending).

## Try it

```bash
cd test-pages && python3 -m http.server 8000
```
- `http://localhost:8000/test-gambling-ad.html` — expect a flag
- `http://localhost:8000/test-social-casino.html` — expect a flag
- `http://localhost:8000/test-safe-control.html` — expect "no risk detected"

## Tests

```bash
cd training/collector && npm install   # once
node tests/run-all.js                  # from the repo root
```
See `docs/testing.md`.

## Layout

`content.js` page logic (full pipeline in the top frame, canvas-game detection only in iframes) ·
`background.js` service worker · `offscreen.js` + `classifier-worker.js` translation and
classification · `popup.*` toolbar popup · `welcome.*` first-run language picker · `i18n.js` strings
· `libs/` vendored Transformers.js / ONNX wasm (patched, see `offscreen.html`) · `test-pages/`
fixtures · `tests/` automated suites · `training/` dev-only data-collection and labeling tools for
the planned fine-tuned classifier.

## Known limitations

- Thresholds are reasoned placeholders, not tuned on a labeled set; most fixes were verified on
  synthetic pages or the reporter's page, not live.
- The zero-shot classifier can flag unrelated short text on confidence alone, and can label a
  gambling operator's own site "an advertisement" — the planned fix is a fine-tuned classifier.
- Ad removal is irreversible for leaf elements; cluster inference (one ad implies its neighbours)
  and overlay hiding are the biggest false-positive risks.
- Canvas-game detection can flag a casino-titled page that has a game-shaped non-game canvas, and
  labels real-money casinos "social casino".
- Redirect protection is gambling-specific and shows a brief flash before reverting.
- See `docs/improvements.txt` section 5 for the full list.
