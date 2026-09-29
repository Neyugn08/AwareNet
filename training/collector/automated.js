// Automated collection mode: headless, visits every URL in ../urls.txt in
// sequence and captures each the same way interactive.js does. Faster for
// volume once a site list exists; some gambling/ad-heavy sites may still
// resist headless automation (anti-bot, heavy client-side rendering) — use
// interactive.js for those. See docs/new_feature_plan.txt, Initiative 1.
//
// Usage: npm run collect:automated [-- --urls <file>]   (default list: ../urls.txt)
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { capturePage, appendJsonlLine, RAW_OUTPUT_PATH } = require('./extract');

// --urls <file> picks another list (one per corpus), resolved from the current directory.
const urlsArgIndex = process.argv.indexOf('--urls');
const URLS_PATH =
  urlsArgIndex !== -1 && process.argv[urlsArgIndex + 1]
    ? path.resolve(process.argv[urlsArgIndex + 1])
    : path.join(__dirname, '..', 'urls.txt');
// A site that has not reached domcontentloaded in this long is skipped (30 s was too slow for a
// list of ~1,000 sites; the dead ones dominated the run time). Placeholder.
const NAV_TIMEOUT_MS = 5000;
// Ad-heavy pages rarely reach Playwright's 'networkidle' (ad/analytics
// SDKs keep polling in the background, so goto() would time out on nearly
// every real target instead of just settling) — 'domcontentloaded' plus a
// fixed settle delay is a deliberately cruder but more reliable stand-in.
// Placeholder value, not validated against real sites yet.
const SETTLE_DELAY_MS = 3000;

// A bare domain ("yabet.com") is not navigable: Playwright's goto() rejects it as an invalid URL,
// so every entry of a scheme-less list was skipped. Default to https://; an explicit http(s)://
// entry is left as written.
function normalizeUrl(entry) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(entry) ? entry : `https://${entry}`;
}

function readUrls() {
  if (!fs.existsSync(URLS_PATH)) {
    throw new Error(
      `${URLS_PATH} not found — create it with one URL per line ` +
        "('#' starts a comment line) before running automated collection."
    );
  }
  return fs
    .readFileSync(URLS_PATH, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map(normalizeUrl);
}

// Every URL gets its OWN browser context, closed afterwards. With one shared page, the previous
// site's late redirect (or popup/timer) fired during the NEXT goto() and cancelled it: "Navigation
// to https://724sports.com/ is interrupted by another navigation to https://www.666casino.com/"
// (666casino.com was the entry before it; 724sports.com worked when listed first). Closing the
// context kills whatever the previous site still had pending. Returns the snapshot; throws on
// navigation failure/timeout.
async function visitUrl(browser, url) {
  const context = await browser.newContext({ bypassCSP: true });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    await page.waitForTimeout(SETTLE_DELAY_MS);
    // capturePage() injects into and reads EVERY frame of the page itself (extract.js).
    return await capturePage(page, { source: 'automated' });
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const urls = readUrls();
  if (urls.length === 0) {
    console.log(`[collector] ${URLS_PATH} has no URLs to visit. Nothing to do.`);
    return;
  }

  const browser = await chromium.launch({ headless: true });

  let captured = 0;
  let skipped = 0;

  for (const url of urls) {
    try {
      const snapshot = await visitUrl(browser, url);
      appendJsonlLine(RAW_OUTPUT_PATH, snapshot);
      captured++;
      console.log(
        `[collector] captured: ${url} ` +
          `(${snapshot.segments.length} segment(s), ${snapshot.adSignals.length} ad signal(s), ` +
          `${snapshot.canvasGameSignals.length} canvas-game signal(s), ${snapshot.frameCount} frame(s))`
      );
    } catch (err) {
      skipped++;
      console.warn(`[collector] skipped ${url}: ${err.message}`);
    }
  }

  await browser.close();
  console.log(`[collector] done. ${captured} captured, ${skipped} skipped, of ${urls.length} URL(s).`);
  console.log(`[collector] output: ${RAW_OUTPUT_PATH}`);
}

module.exports = { normalizeUrl, visitUrl, NAV_TIMEOUT_MS, SETTLE_DELAY_MS };

// Guarded so the helpers can be required (tested) without launching a browser.
if (require.main === module) {
  main().catch((err) => {
    console.error('[collector] fatal error:', err);
    process.exit(1);
  });
}
