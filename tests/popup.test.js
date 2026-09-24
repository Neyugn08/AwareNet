// Popup test: opens popup.html as a tab in the loaded extension and checks the translation
// panel's dismiss/undo flow and the toolbar badge. Run: node tests/popup.test.js
const { chromium } = require(require('path').join(__dirname, '..', 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const EXT = path.join(__dirname, '..', 'extension');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-ext-test-'));
process.on('exit', () => fs.rmSync(PROFILE, { recursive: true, force: true }));
let failures = 0;
const chk = (n, c, e) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? '  ' + e : ''}`); };
(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
  const id = new URL(sw.url()).host;
  await sw.evaluate(() => chrome.storage.local.set({ uiLanguage: 'en', pendingTranslationDownloads: { languageDetector: true, sourceLanguages: ['cs', 'ru', 'sk', 'tr'] } }));
  const errors = [];
  const open = async () => { const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.goto(`chrome-extension://${id}/popup.html`); await p.waitForTimeout(600); return p; };
  const shown = (p) => p.$eval('#translationSection', (e) => !e.hidden);
  const badgeText = () => sw.evaluate(() => chrome.action.getBadgeText({}));
  let p = await open();
  chk('1 panel shown with 5 rows and an x', (await shown(p)) && (await p.$$eval('#pendingList li', (l) => l.length)) === 5 && !!(await p.$('#panelDismiss')));
  chk('1b no per-row x buttons', (await p.$$eval('#pendingList li button', (b) => b.length)) === 0);
  chk('1c toolbar "!" is on', (await badgeText()) === '!', await badgeText());
  await p.click('#panelDismiss');
  await p.waitForTimeout(500);
  chk('2 x hides the whole panel', !(await shown(p)));
  chk('3 "Dismissed" section lists the prompt with Show again', (await p.textContent('#dismissedList')).includes('On-device translation prompt') && (await p.textContent('#dismissedList')).includes('Show again'));
  await p.close();
  p = await open();
  chk('4 stays hidden the next time the popup opens', !(await shown(p)));
  chk('5 toolbar "!" cleared while hidden', (await badgeText()) === '', `"${await badgeText()}"`);
  await sw.evaluate(() => markTranslationPending({ sourceLanguage: 'pl' }));
  await p.reload(); await p.waitForTimeout(500);
  chk('6 a newly detected language does not un-hide it, but is still recorded', !(await shown(p)) && (await sw.evaluate(() => chrome.storage.local.get('pendingTranslationDownloads'))).pendingTranslationDownloads.sourceLanguages.includes('pl'));
  await p.click('#dismissedList .undoBtn');
  await p.waitForTimeout(500);
  chk('7 Show again brings the panel back immediately, with all 5 languages listed', (await shown(p)) && (await p.$$eval('#pendingList li', (l) => l.length)) === 6, String(await p.$$eval('#pendingList li', (l) => l.length)));
  chk('7b Dismissed section empty again, toolbar "!" back', (await p.textContent('#dismissedList')).includes("haven't dismissed anything") && (await badgeText()) === '!');
  await p.close();
  // nothing pending: undo must not show an empty panel
  await sw.evaluate(() => chrome.storage.local.set({ translationPanelDismissed: true, pendingTranslationDownloads: { languageDetector: false, sourceLanguages: [] } }));
  p = await open();
  await p.click('#dismissedList .undoBtn'); await p.waitForTimeout(400);
  chk('8 Show again with nothing pending keeps the empty panel hidden', !(await shown(p)));
  chk('9 no page errors', errors.length === 0, errors.join('|'));
  await ctx.close();
  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
})().catch((e) => { console.error(e); process.exit(1); });
