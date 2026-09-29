// Interactive collection: browse normally in a real Chromium window and press Alt+C on any page,
// tab/popup or iframe to capture its segments/ad/canvas-game signals into
// training/data/collected_raw.jsonl. The fallback for sites that resist headless automation.
// Usage: npm run collect:interactive [-- --channel=chrome]   (--channel=chrome: your installed Google
// Chrome instead of Playwright's Chromium; try it if a Cloudflare check still loops)
'use strict';

const { chromium } = require('playwright');
const {
  capturePage,
  appendJsonlLine,
  migrateProfileIfNeeded,
  USER_DATA_DIR,
  RAW_OUTPUT_PATH
} = require('./extract');

// The persistent profile (USER_DATA_DIR, extract.js) is a dedicated one, never your everyday
// profile: a brand-new anonymous browser is itself a strong CAPTCHA/bot signal on the ad-heavy
// sites this targets.

// Auto-repeat from holding the key down, or a stray double-press, could
// otherwise write the same page to collected_raw.jsonl several times —
// enforced on the Node side (not just the page-side `e.repeat` check below)
// so it applies no matter which frame/tab triggers the capture.
const CAPTURE_COOLDOWN_MS = 1500;

// Cloudflare challenges (R97, probed on kitsu.app / novelupdates.com without human input): with the
// extraction core injected into every frame on every navigation, "Just a moment..." never cleared,
// in Playwright's Chromium or in real Chrome; without it, real Chrome got past the check, while
// Playwright's Chromium mostly stayed on it anyway (hence --channel=chrome). Challenge frames and
// challenged documents are therefore never touched; the page is armed when the real document loads
// after the challenge passes.
function isCloudflareChallengeFrame(frame) {
  const url = frame.url();
  return /^https?:\/\/challenges\.cloudflare\.com\//.test(url) || url.includes('/cdn-cgi/challenge-platform/');
}

// Pages whose current main document is a Cloudflare challenge, read from the navigation response's
// `cf-mitigated: challenge` header (no page script needed). Updated on every main-frame navigation.
const challengedPages = new WeakSet();

// Arms the hotkey inside ONE frame (Page or Frame): keyboard focus is often inside a game iframe
// and keydown does not bubble across frames, so top-frame-only arming would never fire there.
// Called for every frame of every page and re-called on frame navigation to re-arm after the JS
// realm is replaced. Only a small keydown listener goes in; the extraction core is injected at
// capture time by capturePage() (R97: eager injection broke Cloudflare challenges).
async function wireFrame(frame) {
  if (isCloudflareChallengeFrame(frame) || challengedPages.has(frame.page())) return;
  try {
    // Idempotency guard: framenavigated also fires for same-document navigations, where `window`
    // state (and the listener) survives; a real navigation destroys it.
    const alreadyArmed = await frame.evaluate(() => window.__collectorFrameArmed === true).catch(() => false);
    if (alreadyArmed) return;

    await frame.evaluate(() => {
      window.__collectorFrameArmed = true;
      window.addEventListener(
        'keydown',
        (e) => {
          if (e.repeat) return; // OS key-repeat while held — ignore.
          if (e.altKey && e.code === 'KeyC') {
            e.preventDefault();
            window.__collectorCapture();
          }
        },
        true
      );
    });
  } catch (err) {
    // Expected and silent for: chrome://, the PDF viewer, a sandboxed
    // iframe without `allow-scripts`, a cross-origin frame the browser
    // itself blocks for some other reason, or one that detached/navigated
    // away mid-attempt. Not logged per-attempt (unlike the old page-only
    // version) — with per-frame arming now firing on every navigation of
    // every frame, an ad-heavy page's many iframes would otherwise spam
    // the console on every reload.
  }
}

async function wireAllFrames(page) {
  await Promise.all(page.frames().map((frame) => wireFrame(frame)));
}

// Registers a page's own re-arming: framenavigated fires for the page's
// main frame AND every child iframe, covering both "an existing frame
// navigated to a new document" and "a brand-new iframe just attached and
// loaded its src" (e.g. the moment a Facebook game's game-bundle iframe
// mounts after the user clicks into a specific game) — there's no
// separate Playwright event needed for the latter; attaching a frame and
// it loading its first document both funnel through this one event.
function setupPage(page) {
  // Fires before the navigation commits (before framenavigated), so a challenged document is known
  // before wireFrame() would touch it. Cloudflare serves the challenge with `cf-mitigated: challenge`;
  // the document that loads once it passes has no such header and gets armed as usual.
  page.on('response', (response) => {
    try {
      if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
      if (response.headers()['cf-mitigated'] === 'challenge') challengedPages.add(page);
      else challengedPages.delete(page);
    } catch (err) {
      // response.frame() throws for service-worker requests — never a main-frame navigation.
    }
  });
  page.on('framenavigated', (frame) => {
    wireFrame(frame).catch(() => {});
  });
}

async function main() {
  migrateProfileIfNeeded();

  // --channel=chrome: an installed Google Chrome (some bot checks distinguish Chromium's build). It
  // gets its own profile directory: Chrome can upgrade a profile so that Playwright's older Chromium
  // no longer opens it cleanly, so the two never share one.
  const channelArg = process.argv.find((a) => a.startsWith('--channel='));
  const channel = channelArg ? channelArg.slice('--channel='.length) : null;
  const userDataDir = channel ? `${USER_DATA_DIR}-${channel}` : USER_DATA_DIR;

  // --start-maximized + viewport:null make the page fill the OS window. bypassCSP: addScriptTag
  // injects into the page's main world (unlike the extension's isolated world), so a strict
  // script-src would block it at capture time. launchPersistentContext makes the profile persist.
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    // --disable-blink-features=AutomationControlled: a standard flag that suppresses
    // navigator.webdriver. Added because Facebook's login accepted correct credentials + CAPTCHA and
    // then looped back — server-side rejection once automation was detected. A human still does the
    // typing and CAPTCHA.
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled'],
    // Playwright adds --enable-automation by default: the "controlled by automated test software"
    // bar and one more automation signal for bot checks (R97).
    ignoreDefaultArgs: ['--enable-automation'],
    bypassCSP: true,
    viewport: null,
    ...(channel ? { channel } : {})
  });
  if (channel) console.log(`[collector] using channel "${channel}", profile ${userDataDir}`);

  let captureCount = 0;
  let lastCaptureAt = 0;

  // exposeBinding at CONTEXT level applies to every current and future page and frame; its
  // callback's source.page says which page triggered it. capturePage() then captures ALL frames of
  // that page as one merged row.
  await context.exposeBinding('__collectorCapture', async (source) => {
    const now = Date.now();
    if (now - lastCaptureAt < CAPTURE_COOLDOWN_MS) return;
    lastCaptureAt = now;
    try {
      const snapshot = await capturePage(source.page, { source: 'interactive' });
      appendJsonlLine(RAW_OUTPUT_PATH, snapshot);
      captureCount++;
      console.log(
        `[collector] captured #${captureCount}: ${snapshot.url} ` +
          `(${snapshot.segments.length} segment(s), ${snapshot.adSignals.length} ad signal(s), ` +
          `${snapshot.canvasGameSignals.length} canvas-game signal(s), ${snapshot.frameCount} frame(s))`
      );
    } catch (err) {
      console.error('[collector] capture failed:', err.message);
    }
  });

  const initialPage = context.pages()[0] || (await context.newPage());
  setupPage(initialPage);
  await wireAllFrames(initialPage);

  // Wire new tabs/popups after a short grace period, and only if still open: ad popups often close
  // within milliseconds, and injecting into them was pure CDP overhead (the likely cause of reported
  // browser-wide sluggishness).
  const NEW_PAGE_WIRE_DELAY_MS = 500;
  context.on('page', (newPage) => {
    setTimeout(() => {
      if (newPage.isClosed()) return;
      console.log('[collector] new tab/window opened — capture hotkey armed there too.');
      setupPage(newPage);
      wireAllFrames(newPage).catch(() => {});
    }, NEW_PAGE_WIRE_DELAY_MS);
  });

  console.log('[collector] interactive session started.');
  console.log('[collector] browse normally; press Alt+C on any page/tab/iframe to capture it.');
  console.log(`[collector] output: ${RAW_OUTPUT_PATH}`);
  console.log('[collector] close the browser window to end the session.');

  await initialPage.goto('about:blank');

  // launchPersistentContext() returns a BrowserContext, not a Browser —
  // 'close' (not 'disconnected') is the event that fires once the window
  // is closed / the underlying browser process exits.
  await new Promise((resolve) => {
    context.on('close', resolve);
  });

  console.log(`[collector] session ended. ${captureCount} page(s) captured.`);
}

main().catch((err) => {
  console.error('[collector] fatal error:', err);
  process.exit(1);
});
