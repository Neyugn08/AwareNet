# Digital Risk Awareness — MVP Shell

This is the extension-shell step from the build plan: a working Manifest V3
extension that scans page text, translates any non-English segments to
English, and runs the result through a zero-shot classifier
(Transformers.js + `Xenova/bart-large-mnli`).
No fine-tuning, no risk scoring, no intervention tiers yet — those come next.
Right now it just proves the pipeline works: page → content script → background
→ offscreen translate + classify → result → badge on the page + console log.

## Why it's structured this way

Manifest V3 service workers get killed after ~30s idle, which would interrupt
a model load. So the model actually lives in an **offscreen document**
(`offscreen.html`/`offscreen.js`) — a hidden page that stays alive for as long
as the extension needs it. `background.js` is just a router between the
content script and that offscreen document.

The Transformers.js library and the ONNX Runtime wasm binaries are vendored
locally under `libs/` — Manifest V3 doesn't allow executing code fetched from
a remote host, so the *library* has to ship inside the extension. The model
*weights* are data, not code, so those are still fetched from the Hugging
Face Hub the first time the extension runs, then cached by the browser.

## Translation pipeline

The classifier (`Xenova/bart-large-mnli`) is English-only, so non-English
segments are translated first, in this preference order:

1. **Chrome's built-in, on-device Translator/LanguageDetector API**
   (`self.Translator` / `self.LanguageDetector`) — no extra model download of
   our own, and better quality than the small fallback model, especially for
   Vietnamese.
2. **Local Transformers.js fallback** (`Xenova/opus-mt-mul-en`) — used only
   if the built-in API isn't present, or a given source language's on-device
   model isn't downloaded yet (see limitation below).
3. **Original text** — if both of the above fail, the untranslated segment is
   classified as-is rather than dropped.

Each step logs clearly which path ran, so `[offscreen]` console output tells
you exactly why a given segment took the path it did.

## Install (load unpacked)

1. Unzip this folder somewhere permanent (don't delete it after loading —
   Chrome loads the extension directly from these files).
2. Go to `chrome://extensions`, enable **Developer mode** (top right).
3. Click **Load unpacked**, select this folder.
4. Open `chrome://extensions`, find this extension, click **service worker**
   under "Inspect views" to see background console logs.

## Try it on the test pages

The test pages are plain HTML files, not part of the extension package —
serve them locally so they load as real `http://` pages (avoids file://
permission quirks):

```bash
cd test-pages
python3 -m http.server 8000
```

Then visit, with the extension loaded:
- `http://localhost:8000/test-gambling-ad.html` — expect a flag
- `http://localhost:8000/test-social-casino.html` — expect a flag
- `http://localhost:8000/test-safe-control.html` — expect "no risk detected"

You'll see a small badge in the bottom-right corner of the page, and full
classification output (`labels`, `scores`) in that page's own DevTools
console (F12 → Console), not the background service worker console.

## First run will be slow

The model (~110MB quantized) downloads from the Hugging Face Hub on first
use and is cached by the browser after that — expect the first classification
on the first test page to take a while depending on your connection. Later
loads should be fast.

## Known limitations at this stage

- No risk scoring / exposure tracking yet — every page is classified in
  isolation.
- No whitelist or settings UI yet. There is a toolbar popup, but it does
  exactly one thing: trigger the built-in translation model download (see
  below) — it's not a settings surface.
- Threshold for "flagged" in the badge (`score > 0.5`) is a placeholder for
  eyeballing results, not the tuned production threshold from the spec.
- Zero-shot only — no fine-tuning yet, so expect some real-world misses,
  especially on ambiguous or heavily abbreviated ad copy. That's exactly
  what this manual testing step is meant to surface.
- Chrome's built-in Translator/LanguageDetector `create()` can only trigger
  its own on-device model *download* in response to a user gesture. The
  offscreen document is opened automatically at `document_idle`, never from
  a click, so the first time a given source language is encountered — before
  Chrome has that language's model cached — the built-in path fails fast
  (by design; see `offscreen.js`) and falls back to the local model instead
  of hanging on a download that can never start. `offscreen.js` records
  which language(s) it needed in `chrome.storage.local`, and the toolbar
  popup (`popup.html`/`popup.js`) reads that list and does the actual
  `create()` calls on click — a real user gesture, in the same
  `chrome-extension://` origin as the offscreen document, so the download
  it starts is usable there immediately. The badge on a page that fell back
  to the local model also links back to this: "click the toolbar icon to
  enable on-device translation." Once downloaded, the built-in API is used
  normally on later runs without needing the popup again for that language.
- The local fallback model (`Xenova/opus-mt-mul-en`) is loaded with
  `graphOptimizationLevel: 'disabled'`, working around a known
  transformers.js/onnxruntime-web bug where the default optimizer rewrites
  this model's tied embedding weights into an op that its q8 export is
  missing scale data for (see
  [huggingface/transformers.js#1707](https://github.com/huggingface/transformers.js/issues/1707)).
  This trades a little inference speed for a model that actually loads.
- You may see a `MarianTokenizer is not yet supported by ... "fast"
  tokenizers` warning in the console when the local fallback model loads.
  That's expected — it's Transformers.js falling back to its slow tokenizer
  path for this model architecture — and doesn't indicate a bug.
