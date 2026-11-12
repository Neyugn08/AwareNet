# Testing

## Automated suites (`tests/`)

```bash
cd training/collector && npm install     # once: installs Playwright + Chromium
node tests/run-all.js                    # from the repo root; ~2 minutes
```
On WSL / minimal Linux, Chromium may need system libraries (`npx playwright install-deps`, needs
sudo); without sudo, extract the missing `.deb`s and point `LD_LIBRARY_PATH` at them.

| Suite | What it runs | Covers |
|---|---|---|
| `synthetic.test.js` | real `content.js` + `i18n.js` (+ `exposure-log.js`, as in every stubbed suite) injected into route-served pages (`http://*.test`) with a stubbed `chrome` API | canvas-game identity+canvas path (responsive canvas, aspect bound, Vietnamese NFC/NFD titles, hostname matching, meta terms, late `<title>`), attribute path in iframes, iframe log dedupe, fallback badge |
| `extension.test.js` | `extension/` loaded as an unpacked extension in headless Chromium | blank/`document.write` frames (3 s delay, silent until a canvas exists, size gate + resize wake), cross-origin iframe identity via the background, badge shown on the TOP frame and cleared when the iframe is removed, top-origin dismissal, ad-style canvas does not qualify |
| `popup.test.js` | `popup.html` opened as a tab in the loaded extension | translation-panel "x", persistence, toolbar "!" clearing, undo, Dismissed list |
| `hijack.test.js` | `extension/` loaded as an unpacked extension; route-served `*.test` pages | gambling client_redirect (meta refresh to `casino88.test`) is REVERTED, not the tab closed, after the service worker's in-memory state is wiped as an idle shutdown would (P136); the revert target is mirrored to `chrome.storage.session`; P150: a new tab on `wiki.test/wiki/Poker` stays open (the old hostname+path regex closed it), a new tab on a casino host is closed; H0 polls up to 3 s for the mirrored URL (R136) |
| `gambling-host.test.js` | Node only (no browser) | P150 hostname matcher: keyword / bet-token / TLD / weak-shape-on-uncommon-TLD / known-list positives; P150's words and paths, anti-gambling sites, weak shapes on common TLDs and keyword exceptions are negatives; path ignored. Precision/recall on real lists: `training/hijack_eval/` |
| `exposure-dismiss.test.js` | real `content.js` + `i18n.js` with a stubbed `chrome` (like `synthetic.test.js`) | per-origin dismiss button on a canvas-game-only flag, dismissing the TOP hostname; no such button on an iframe's fallback badge (P137); exposure-log day key in local time (Asia/Ho_Chi_Minh, clock fixed at 02:00 local) and 30-day pruning (P138) |
| `risk-score.test.js` | Node only (no browser) | `computeRiskScore()` (P143): local-day windows (last 7 / days 8-30), caps, trend incl. zero baseline, tier bounds, old UTC keys and malformed/negative/missing values |
| `visible-time.test.js` | real `content.js` + `i18n.js` + `exposure-log.js` + `risk-score.js`, stubbed `chrome`, Playwright `page.clock`, emulated `visibilityState` | flaggedVisibleMs (P142): 15 s flush, flush on hidden, nothing while hidden or unflagged, pagehide, one flagged count per page, SPA route reset, bfcache; shadow score log line and its dedupe; the local fallback counts every flagged route (no visit dedupe); P153 with a stubbed background (writes sent as RECORD_EXPOSURE, only `flagged` asks for dedupe, no double write, shadow log from the answer, `ok:false` not retried locally) |
| `exposure-background.test.js` | `extension/` loaded as an unpacked extension; route-served canvas-game and gambling-ad pages | P153: the pagehide flush lands on reload and on tab close (fails against the pre-P153 code); P152 in the background: reload and SPA route not recounted, a new tab is, recounted after 30 min, and counted after a simulated reinstall (both storage areas cleared, R117); ad-only page: ad removed and `adsRemoved` logged, but no flagged visit and no visible time (R117); SPA routes changed by the PAGE's own `pushState` (main world, unlike the stubbed suites, which run content.js in the page world and so cannot catch isolated-world bugs): badge cleared, no visible time on a neutral route, same visit on return (R118) |
| `offscreen-language.test.js` | Node only (function sliced from `offscreen.js`) | R144 `looksNonEnglish()`: English with £/€, emoji and typographic punctuation is not sent to translation; Vietnamese (NFC and NFD), Japanese, Russian, French are |
| `page-scan.test.js` | real `content.js` + `i18n.js`, stubbed `chrome` | R147: ad false-positive shapes (base64 icon in a doubleclick link, 18x18 icon, hidden 1x1 Floodlight iframe, long random IDs hiding "-abcd12-" in a Floodlight param and a blogger path) do not qualify; real ads (alt brand, file-name brand, glued anchor hostname, Tic88 728x90, alt brand with data: src, camel-case SunWin / HitClub88 in URLs, R148) still do; AwareNet's own badge text is never extracted on a sparse page (leaf-text tier). `CONTENT_JS=<path>` runs it against another content.js |
| `edu-explainer.test.js` | Node (card rules) + real `content.js` + `i18n.js` + `exposure-log.js` + `edu-cards.js`, stubbed `chrome` | Explainer panel and card v2 (edu proposal sections 3 and 5). Card rules: VI+EN title, visible text (<= 2 sentences, EN <= 40 words), efficacy line, "Xem thêm" (<= 3 sentences), icon, source + ref; no "slot" in Vietnamese; no controlling / "responsible gambling" wording; no card shared by social and operator; hook cards' efficacy line has no number (L7); series orders (L8); every category >= 2 cards; all strings in VI and EN. Rotation (unseen first, least recently shown, never the same card twice in a row) and counters incl. per card (closedFastByCard, expandedByCard). Panel: CTA footer strip; trigger quoted (canvas / ad / text), scrollable, never parsed as HTML; no label-explanation line; badge text capitalized; series tag + efficacy line; "Xem thêm" closed by default, opens detail + source, counts `expanded`, resets on the next card; "Xem thẻ khác" cycles and wraps; survives rescans; Close / CTA toggle / SPA route change close it; borderline badge has no CTA. Under hostile page CSS the CTA strip spans the badge bottom and no button is restyled (R122/R131) |
| `text-decision.test.js` | real `content.js` + `i18n.js`, stubbed `chrome`, hand-made classifier results (no model) | P141 combined score (a 0.50/0.40/0.10 split flags alone), segment counting for the 2-segment rule, keyword path, missing-neutral fallback (sum, never neutral = 0), clean / borderline / flagged badges (P144) |
| `collector.test.js` | `training/collector/` scripts against a local HTTP server and headless Chromium | bare-domain URL normalization, one visit's late redirect not cancelling the next visit, 5 s navigation timeout, no script uses an unimported `chromium`/`fs`/`os`/`path`/`readline` (`node --check` cannot see that), `translate.js`'s language detection, secure-context page, user activation, and `translate.js` `main()` end to end in a temp data dir/profile (asserts what holds whether or not models can download: no-translation rows written, no hang, a stalled download reported with exit 1). Does NOT verify an actual translation or run `interactive.js` |

## Training data checks (`training/`, R104)

- `training/data_checks.py` runs **before every `train.py` run and `--dry-run`**, on the exact data
  and split that run would use. If any check fails, nothing is trained and the terminal lists each
  failed check and its problems. There is no bypass flag. Standalone:
  `python3 training/data_checks.py --exclude-synthetic --split-seed 42`.
- The 15 checks:
  - schema;
  - every row with a URL in its notes has a site key (R107);
  - no text carrying two labels;
  - evaluation sets present, and the MySydney / LUCKY88 anchors;
  - no test-set site in training (by registrable domain);
  - no seed / test / regression / reference text or near-duplicate in training;
  - evaluation sets disjoint;
  - test-set integrity (at most 10 rows per site, no duplicates);
  - train/val: no shared site, no shared text, at least 15 rows and 3 sites per label in val,
    per-site val cap, split deterministic;
  - the 500-character cut is the same in `offscreen.js`, `evaluate.js` and training.
- Warnings are printed but never block: unreviewed evaluation labels, cross-site template
  near-duplicates between train and val, and seed sites shared with training or test.
- Unit tests: `python3 -m unittest discover -s training/tests` (no torch needed). A clean
  synthetic dataset must pass, and each planted problem must fail the right check. The planted
  problems include this project's real ones: a seed row in training, a test site under another
  subdomain, a 2-site val class, a changed production cut, a rule-code prefix hiding the site URL,
  a reference row in training. The tests also confirm that `train.py` trains nothing when a check
  fails (26 tests).

Notes:
- They test synthetic pages, not live sites, and are not a labeled-set evaluation.
- The suites never touch `training/data/*.jsonl` (real collected data).
- A stubbed `chrome` needs `runtime.onMessage` now that the top frame registers a listener.
- Add a case here for every detection/keyword change (see architecture.txt, conventions).

## Manual protocol (P98)

Purpose: turn "user reports a bug, a round happens" into "did round N regress anything round N-1
fixed". The project has no labeled dataset and cannot reproduce live ad networks, redirects or
popups on demand, so live checks are manual. **Scaffold only** — no round-log row has been filled
in from a real run. Unlike the other docs, this round log should not be summarized away: it is
meant to accumulate comparable evidence.

## Fixed URL pool

### Bundled `test-pages/`
Serve locally first (see README's "Try it on the test pages"):
```bash
cd test-pages
python3 -m http.server 8000
```
- `http://localhost:8000/test-gambling-ad.html` — expect a flag
- `http://localhost:8000/test-social-casino.html` — expect a flag
- `http://localhost:8000/test-safe-control.html` — expect "no gambling content detected"

### Real sites from this project's own bug history
Referenced already in `docs/changes.txt`/`docs/improvements.txt` — **verify
each is still appropriate/safe to visit before testing**; none of these
have been re-confirmed recently, and a site's ownership/content can
change over time.
- `uk88chinhhang.com` — root causes GG/LL/MM/OO (full-viewport popup overlay)
- `bom88.fashion` — root cause JJ (new-tab redirect hijack)
- `gemwin.biz` — root cause JJ (in-place redirect hijack)

Add any further real site you test against here (with the date and what
you were checking for) so it joins the fixed pool for future rounds
instead of being a one-off.

## Metrics to check per URL, per round

1. **Detection rate** — did it flag a real gambling page/ad? (Y/N/N-A)
2. **False-positive rate** — did it flag anything that ISN'T gambling-related?
3. **Ad-identification rate** — how many real gambling ads found, out of how many actually on the page?
4. **Ad-removal collateral damage** — did it remove/hide anything that wasn't a gambling ad?
5. **Hijack-protection accuracy** — for a redirect-hijack URL: correct revert/close, no false trigger on a legitimate redirect?
6. **Perceived slowdown** — did browsing feel slower? (subjective; note roughly how much)
7. **User-perceived usefulness** — free-text impression

## Round log

| Round | Date | URL | Detection | False positive? | Ads found/total | Removal collateral damage? | Hijack accuracy | Perceived slowdown | Notes |
|---|---|---|---|---|---|---|---|---|---|
| — | — | *(not yet run)* | | | | | | | |
