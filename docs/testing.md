# Manual test protocol (P98)

Purpose: turn "user reports a bug, a round happens" into "did round N
regress anything round N-1 fixed" — see `docs/improvements.txt` root
cause XX. This project has no labeled dataset and can't reproduce live
ad networks/redirects/popups on demand, so this is a **manual, by-hand**
protocol, not an automated test suite.

This file is a **scaffold only** as of 2026-09-11 — no rows in the round
log below have been filled in from an actual browser run (the assistant
that created this file has no browser access in this environment). Fill
in a row after manually loading the unpacked extension and visiting a
URL from the pool below.

Unlike `changes.txt`/`improvements.txt`, this file's round log should
**not** be summarized away during a future condensation pass — it's
meant to accumulate comparable-over-time evidence, not a narrative.

## Fixed URL pool

### Bundled `test-pages/`
Serve locally first (see README's "Try it on the test pages"):
```bash
cd test-pages
python3 -m http.server 8000
```
- `http://localhost:8000/test-gambling-ad.html` — expect a flag
- `http://localhost:8000/test-social-casino.html` — expect a flag
- `http://localhost:8000/test-safe-control.html` — expect "no risk detected"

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
