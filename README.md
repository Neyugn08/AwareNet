# Digital Risk Awareness

A Manifest V3 extension that detects gambling-related content and gambling
ads on web pages, using a local zero-shot classifier
(Transformers.js + `Xenova/bart-large-mnli`) for page text and a separate
pattern-match path for ad images/iframes. When it finds a gambling ad, it
deletes it from the page. It also reverts/closes tabs that get hijacked
into redirecting to a gambling site on any click. No fine-tuning, no risk
scoring, no exposure tracking yet — see "Known limitations" below.
Tested (as of 2026-09-07) against 2 real websites carrying real gambling
ads, in addition to the bundled `test-pages/` fixtures — see
`docs/improvements.txt`'s "Field validation" note and `docs/changes.txt`
for what that testing has and hasn't confirmed so far.

First target audience is Vietnamese speakers, but the extension is
bilingual: a fresh install opens a simple language-choice page
(`welcome.html`) shown in both Vietnamese and English at once, and
everything the extension displays afterward — page badges, the toolbar
popup, the toolbar tooltip — follows whichever one is picked (see
"Display language"). Developer-facing console logs stay in English
regardless of that choice.

## How a page gets scanned

page load → content script extracts text + scans images/iframes for ad
patterns → non-English text goes to the offscreen document for
translation + classification → badge shows the result on the page →
qualifying gambling ads are deleted from the DOM. Separately, and
independently of any of that, the background service worker watches for
navigation events and reverts/closes any tab that gets redirected to a
gambling site via a click-hijack.

## Why it's structured this way

Manifest V3 service workers get killed after ~30s idle, which would
interrupt a model load. So the model actually lives in an **offscreen
document** (`offscreen.html`/`offscreen.js`) — a hidden page that stays
alive for as long as the extension needs it. `background.js` ensures that
document exists, and separately handles translation-download bookkeeping
and the redirect-hijack protection (neither needs the offscreen document
at all).

The Transformers.js library and the ONNX Runtime wasm binaries are
vendored locally under `libs/` — Manifest V3 doesn't allow executing code
fetched from a remote host, so the *library* has to ship inside the
extension. The model *weights* are data, not code, so those are still
fetched from the Hugging Face Hub the first time the extension runs, then
cached by the browser.

## Translation pipeline

The classifier (`Xenova/bart-large-mnli`) is English-only, so non-English
segments need translation first. That translation uses **only** Chrome's
built-in, on-device Translator/LanguageDetector API (`self.Translator` /
`self.LanguageDetector`) — no bundled fallback model. If a segment needs
translation and the built-in API can't currently provide it (not present
on this Chrome, or its on-device model isn't downloaded yet), that
segment is **skipped** rather than classified untranslated. The page's
badge says how many segments were skipped this way and to click the
toolbar icon to fix it — the toolbar icon itself also gets a small red
`!` badge whenever anything is pending, so the notification isn't only
visible on pages that happen to show a badge.

The built-in API can only trigger its own model *download* in response to
a real user click — never from the offscreen document, which never gets
one. `popup.html`/`popup.js` exists specifically to supply that click: it
lists whichever language(s) `offscreen.js` has recorded as needed and
downloads them on click. Vietnamese is pre-seeded as a pending download
**only if the user picked Vietnamese** on the first-install welcome page
(see "Display language" below) — previously this was unconditional for
every install regardless of who was using it.

Each step logs clearly which path ran, so `[offscreen]` console output
tells you exactly why a given segment took the path it did.

## Display language

On first install, `background.js` opens `welcome.html` — a small page
shown in both Vietnamese and English at once (no language preference
exists yet to pick one), asking which language the extension itself
should use. That choice is stored in `chrome.storage.local`
(`uiLanguage`) and drives every genuinely user-facing piece of text
afterward: the page badges (`content.js`), the toolbar popup
(`popup.html`/`popup.js`), and the toolbar icon's tooltip
(`background.js`). Picking Vietnamese also pre-seeds the vi→en
translator as a pending download, same as installs did unconditionally
before this existed; picking English does not, though a Vietnamese page
visited later still triggers the normal on-demand "click the toolbar
icon to enable" flow regardless of this choice.

`i18n.js` holds the shared string table both languages pull from —
loaded into every execution context that needs it (content scripts, the
background service worker via `importScripts()`, and each extension page
via a `<script>` tag), since this project has no bundler/module system to
share code another way. It deliberately does **not** cover two things:
developer-facing `console.log`/`console.warn` diagnostics anywhere in the
extension (always English, so they keep matching what's quoted in
`docs/improvements.txt`/`docs/changes.txt` and stay easy to paste into a
bug report), and the classifier's own candidate labels in `offscreen.js`
(`CANDIDATE_LABELS`/`NEUTRAL_LABEL` — these are English hypothesis text
scored by the model itself, not display text; `i18n.js`'s
`displayLabel()` is the separate, display-only translation layer between
those internal labels and what a badge actually shows).

An install that predates this feature (upgraded rather than freshly
installed) never saw `welcome.html`, so `uiLanguage` stays unset for it —
everything falls back to Vietnamese, matching this extension's original
all-Vietnamese behavior, so no existing user sees a change.

## Ad detection and removal

Gambling ad banners are frequently pure images (or iframe/div-based
ad-network creatives) with little to no surrounding text, and the
brand-heavy alt/src text they do have isn't something the zero-shot
classifier judges reliably. `content.js`'s `extractAdSignals()` is a
separate, non-NLI pattern-match path for this: brand-name/digit-suffix
patterns, ad-path markers, known ad-hosting CDN domains, and a wrapping
`<a>` link's own href/hostname (some ads carry no brand signal on the
`<img>` itself, only on the link it's wrapped in). If one ad in a shared
container qualifies, every other image/iframe sharing that container is
treated as qualifying too — normal pages don't mix a single gambling ad
in with unrelated content.

Qualifying ad elements are **deleted outright** — not hidden, not
replaced with a placeholder. If the ad sits inside a dedicated
full-viewport popup overlay (a dimmed backdrop with its own close
button), that whole overlay is removed too, not just the inner creative.
This is the only DOM-mutating behavior in the extension; every other
detection path only ever reports (badge/console), never touches page
content.

Many real ads are injected asynchronously (lazy-loaded, or their
identifying attributes populate after the element is already in the DOM)
well after the page finishes loading, and some sites actively re-insert
an ad right after it's removed. A `MutationObserver` re-scans and
re-removes ad signals on both node insertions and attribute changes for
up to 2 minutes after page load to handle both cases, plus a synchronous
fast path that removes an obviously-qualifying freshly-inserted element
immediately rather than waiting on the debounced rescan.

If a flagged result comes ENTIRELY from ad signals with no corroborating
page text, the badge says so explicitly ("gambling-related ad detected —
this page itself may not be a gambling site") rather than implying the
page itself is a gambling site — gambling operators rarely advertise a
different gambling brand on their own pages, so an ad-only signal is
weaker evidence about the page itself than it is about what it's
advertising.

## Redirect-hijack protection

Some ad-supported sites redirect the whole tab to a gambling site on any
click on the page — either a script forcing `window.location`, or (more
commonly observed) a real full-page invisible `<a>` overlay pointing at
an ad-tracking URL that HTTP-redirects to the gambling destination. This
is independent of the ad-detection/text-classification pipeline above:
`background.js` watches `chrome.webNavigation.onCommitted` for any
main-frame navigation that both (a) arrived via a redirect
(`client_redirect` or `server_redirect` transition qualifier — a plain
link click straight to a URL with no redirect involved is left alone) and
(b) lands on a URL matching gambling brand/keyword patterns. When both
are true, it reverts the tab to the last known-safe URL, or closes the
tab outright if there's no legitimate prior page to go back to (e.g. a
freshly `window.open()`-ed tab). Requires the `webNavigation` permission.

This produces a "flash then revert" experience, not a clean prevention —
the navigation has already committed by the time the extension reacts.
It's also gambling-specific, not a general anti-hijack/anti-clickjacking
feature: it relies on the destination URL matching known gambling
patterns, which doesn't generalize to other kinds of hijacking (e.g.
affiliate/coupon-site redirect schemes) without a different signal
(detecting the suspicious click itself, not the destination).

## Install (load unpacked)

1. Unzip this folder somewhere permanent (don't delete it after loading —
   Chrome loads the extension directly from these files).
2. Go to `chrome://extensions`, enable **Developer mode** (top right).
3. Click **Load unpacked**, select this folder.
4. Open `chrome://extensions`, find this extension, click **service worker**
   under "Inspect views" to see background console logs (translation
   download state, redirect-hijack detection).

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
classification output (`labels`, `scores`) plus ad-scan/removal logs in
that page's own DevTools console (F12 → Console), not the background
service worker console — that one only carries translation-download and
redirect-hijack logs.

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
  above) — it's not a settings surface.
- Zero-shot only — no fine-tuning yet, so expect some real-world misses,
  especially on ambiguous or heavily abbreviated ad copy. That's exactly
  what this manual testing step is meant to surface.
- Ad detection's cluster-inference step (treating every ad sharing a
  container with a confirmed match as also gambling-related) is the
  single largest false-positive risk in the extension — a wrong match on
  one image can sweep in unrelated images sharing that container, and
  removal is irreversible (no undo, no placeholder). It's been tuned down
  after a real false positive (a movie-poster grid), but the risk isn't
  eliminated. Same caveat applies to full-viewport-overlay removal: a
  false-positive ad match sitting inside a genuinely legitimate overlay
  (a cookie-consent banner, an age gate) would take that whole overlay
  with it.
- Redirect-hijack protection is gambling-specific and destination-based —
  it can't distinguish a hijack from a genuinely intentional click on a
  visible link that happens to route through a tracking redirect to a
  matching domain, and it doesn't cover non-gambling hijacking schemes at
  all (see "Redirect-hijack protection" above).
- See `docs/improvements.txt` for the full, current list of known open
  issues, proposals, and design trade-offs; `docs/changes.txt` for
  exactly what's shipped and what's still unverified against a real page.
