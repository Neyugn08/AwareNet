// Shared helpers for both collector modes. To avoid train/production extraction drift,
// getExtractionCoreSource() slices the EXTRACTION_CORE region out of ../../extension/content.js and
// injects that exact source into every frame of a Playwright page (capturePage()), matching the
// extension's all_frames:true. Changes to content.js extraction flow through as long as they stay
// inside the markers.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Dedicated persistent browser profile shared by interactive.js and translate.js (translate.js
// needs the translation model interactive.js's profile already downloaded). Lives OUTSIDE the repo:
// real browsing cache grew to 677MB, inside the folder loaded as the unpacked extension.
const USER_DATA_DIR = path.join(os.homedir(), '.risk-ext-collector', 'chrome-profile');
const OLD_IN_REPO_USER_DATA_DIR = path.join(__dirname, '.chrome-profile');

// Moves an old in-repo profile to USER_DATA_DIR (once, if the new one does not exist yet).
function migrateProfileIfNeeded() {
  if (fs.existsSync(USER_DATA_DIR) || !fs.existsSync(OLD_IN_REPO_USER_DATA_DIR)) return;
  fs.mkdirSync(path.dirname(USER_DATA_DIR), { recursive: true });
  fs.renameSync(OLD_IN_REPO_USER_DATA_DIR, USER_DATA_DIR);
  console.log(`[collector] moved existing profile out of the repo: ${USER_DATA_DIR}`);
  console.log('[collector] (preserves your existing logins/cookies — nothing to redo)');
}

const CONTENT_JS_PATH = path.join(__dirname, '..', '..', 'extension', 'content.js');
const START_MARKER = '// === EXTRACTION_CORE_START ===';
const END_MARKER = '// === EXTRACTION_CORE_END ===';

function getExtractionCoreSource() {
  const source = fs.readFileSync(CONTENT_JS_PATH, 'utf8');
  const startIdx = source.indexOf(START_MARKER);
  const endIdx = source.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(
      `Could not find EXTRACTION_CORE markers in ${CONTENT_JS_PATH} — ` +
        'content.js was likely edited without keeping the marker comments ' +
        'around extractSegments()/extractAdSignals() intact. Fix the markers ' +
        'before collecting more data, or this tool silently drifts from ' +
        'production extraction.'
    );
  }
  return source.slice(startIdx + START_MARKER.length, endIdx);
}

// Takes a Page or Frame. One injection per JS realm: the core declares top-level `const`s, so a
// second injection into the same realm throws "Identifier has already been declared". Callers that
// may re-inject into a frame that has not really navigated (interactive.js re-arms on
// same-document navigations too) need their own guard — it lives there.
async function injectExtractionCore(pageOrFrame) {
  await pageOrFrame.addScriptTag({ content: getExtractionCoreSource() });
}

// Runs inside a frame (via frame.evaluate) after injectExtractionCore().
// Returns a JSON-serializable snapshot only — extractAdSignals()'s
// `element` DOM references never cross the evaluate() boundary.
function collectFrameSnapshot(topPage) {
  /* eslint-disable no-undef */
  const segments = extractSegments();
  const { signals: adSignals, elements } = extractAdSignals();
  // P119: inside an iframe the shipped extension gets the top tab's
  // url/title/size from the background (sender.tab) since it can't read
  // them itself; `topPage` is the collector's stand-in for that message.
  const canvasGameSignals = extractCanvasGameSignals(
    window === window.top ? undefined : { tabIdentity: topPage }
  ).signals;
  return {
    segments,
    adSignals: adSignals.map((s) => ({ label: s.label, sequence: s.sequence })),
    adElementCount: elements.length,
    canvasGameSignals: canvasGameSignals.map((s) => ({ label: s.label, sequence: s.sequence }))
  };
  /* eslint-enable no-undef */
}

// Walks page.frames(): Playwright's page.evaluate/addScriptTag touch only the top frame, so a
// Facebook Instant Games-style embed in an iframe would otherwise never be seen. Playwright/CDP can
// read a cross-origin iframe's DOM directly (no CORS concern for DOM/attributes; canvas pixels are
// a separate matter, unattempted).
async function captureFrame(frame, topPage) {
  try {
    await injectExtractionCore(frame);
    return await frame.evaluate(collectFrameSnapshot, topPage);
  } catch (err) {
    // A sandboxed iframe without `allow-scripts`, a cross-origin frame the
    // browser itself blocks for some other reason, or one that detached/
    // navigated away mid-capture — not fatal to the overall page capture,
    // just means this one frame's content isn't included this time.
    return null;
  }
}

async function capturePage(page, extra) {
  const frames = page.frames();
  // Same fields the extension's GET_TAB_IDENTITY reply carries. Known small
  // drift: the extension skips the attribute path in blank-class frames
  // (P119); the collector runs it everywhere, so it can only capture MORE.
  const topPage = {
    url: page.url(),
    title: await page.title(),
    ...(await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })))
  };
  const perFrame = await Promise.all(frames.map((frame) => captureFrame(frame, topPage)));

  const merged = { segments: [], adSignals: [], adElementCount: 0, canvasGameSignals: [] };
  let framesWithContent = 0;
  for (const r of perFrame) {
    if (!r) continue;
    if (r.segments.length > 0 || r.adSignals.length > 0 || r.canvasGameSignals.length > 0) framesWithContent++;
    merged.segments.push(...r.segments);
    merged.adSignals.push(...r.adSignals);
    merged.adElementCount += r.adElementCount;
    merged.canvasGameSignals.push(...r.canvasGameSignals);
  }

  return {
    url: page.url(),
    title: await page.title(),
    ...merged,
    // Debug/context only — lets a later review of collected_raw.jsonl tell
    // "this page had iframes with real content" apart from "top frame
    // only," without needing per-segment frame attribution (label_cli.js
    // already flattens segments/signals regardless of origin frame, so
    // that finer-grained tracking isn't needed for labeling itself).
    frameCount: frames.length,
    framesWithContent,
    timestamp: new Date().toISOString(),
    ...extra
  };
}

// RISK_EXT_DATA_DIR lets tests run the scripts against a throwaway directory; unset = training/data.
const DATA_DIR = process.env.RISK_EXT_DATA_DIR || path.join(__dirname, '..', 'data');
const RAW_OUTPUT_PATH = path.join(DATA_DIR, 'collected_raw.jsonl');
// translate.js's output — original-language text alongside its English
// translation. Deliberately a SEPARATE file from RAW_OUTPUT_PATH, never
// merged into it: the user wants both kept (translated for training,
// original preserved for other uses — Vietnamese-language gambling data
// being comparatively rare and worth keeping on its own).
const TRANSLATED_OUTPUT_PATH = path.join(DATA_DIR, 'translated.jsonl');

function appendJsonlLine(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, 'utf8');
}

function readJsonlLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

module.exports = {
  getExtractionCoreSource,
  injectExtractionCore,
  capturePage,
  appendJsonlLine,
  readJsonlLines,
  migrateProfileIfNeeded,
  USER_DATA_DIR,
  DATA_DIR,
  RAW_OUTPUT_PATH,
  TRANSLATED_OUTPUT_PATH
};
