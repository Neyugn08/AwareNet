// Automated collection mode: headless, visits every URL in ../urls.txt in
// sequence and captures each the same way interactive.js does. Faster for
// volume once a site list exists; some gambling/ad-heavy sites may still
// resist headless automation (anti-bot, heavy client-side rendering) — use
// interactive.js for those. See docs/new_feature_plan.txt, Initiative 1.
//
// Usage: npm run collect:automated
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { capturePage, appendJsonlLine, RAW_OUTPUT_PATH } = require('./extract');

const URLS_PATH = path.join(__dirname, '..', 'urls.txt');
const NAV_TIMEOUT_MS = 30000;
// Ad-heavy pages rarely reach Playwright's 'networkidle' (ad/analytics
// SDKs keep polling in the background, so goto() would time out on nearly
// every real target instead of just settling) — 'domcontentloaded' plus a
// fixed settle delay is a deliberately cruder but more reliable stand-in.
// Placeholder value, not validated against real sites yet.
const SETTLE_DELAY_MS = 3000;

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
    .filter((line) => line && !line.startsWith('#'));
}

async function main() {
  const urls = readUrls();
  if (urls.length === 0) {
    console.log(`[collector] ${URLS_PATH} has no URLs to visit. Nothing to do.`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ bypassCSP: true });
  const page = await context.newPage();

  let captured = 0;
  let skipped = 0;

  for (const url of urls) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      await page.waitForTimeout(SETTLE_DELAY_MS);
      // capturePage() injects into and reads EVERY frame of the page
      // itself (extract.js) — no separate injectExtractionCore(page) call
      // needed here anymore.
      const snapshot = await capturePage(page, { source: 'automated' });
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

main().catch((err) => {
  console.error('[collector] fatal error:', err);
  process.exit(1);
});
