// Stubbed-chrome content.js test (like synthetic.test.js) for Initiative 2 PR-1/PR-2: flagged
// visible time in exposureLog (P142) and the shadow-mode risk score log line (P143). Time is driven
// by Playwright's page.clock; document.visibilityState is emulated with a getter + a dispatched
// visibilitychange. Run: node tests/visible-time.test.js
const R = require('path').join(__dirname, '..');
const { chromium } = require(require('path').join(R, 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs'), path = require('path');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x !== undefined ? '  ' + x : ''}`); };
const read = (f) => fs.readFileSync(path.join(R, 'extension', f), 'utf8');
const STUB = `window.__store={uiLanguage:'en'};window.chrome={storage:{local:{get:(k,cb)=>cb(typeof k==='string'?{[k]:window.__store[k]}:{}),set:(o,cb)=>{Object.assign(window.__store,JSON.parse(JSON.stringify(o)));cb&&cb()}}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const VIS = `window.__vis='visible';Object.defineProperty(Document.prototype,'visibilityState',{get(){return window.__vis},configurable:true});window.__setVis=(v)=>{window.__vis=v;document.dispatchEvent(new Event('visibilitychange'))};`;
const GAME = '<!doctype html><html><head><title>Mega Slots</title></head><body style="margin:0"><canvas id="c" style="width:1200px;height:650px;display:block"></canvas></body></html>';
const NEUTRAL = '<!doctype html><html><head><title>Garden notes</title></head><body><h1>Tomatoes</h1><p>Water them in the morning and keep the soil moist but not wet.</p></body></html>';
const TODAY = '2026-09-26';
// page.clock.install() also lets time flow in real time between calls: allow a few ms of slack.
const about = (v, ms) => typeof v === 'number' && Math.abs(v - ms) <= 50;

(async () => {
  const browser = await chromium.launch({ headless: true });
  const open = async (html) => {
    const c = await browser.newContext({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1280, height: 720 } });
    const p = await c.newPage();
    const shadow = [];
    p.on('console', (m) => { if (m.text().includes('risk score (shadow')) shadow.push(m.text()); });
    await p.clock.install({ time: new Date('2026-09-26T10:00:00+07:00') });
    await p.route('http://*.test/**', (r) => r.fulfill({ contentType: 'text/html', body: html }));
    await p.goto('http://site.test/');
    for (const src of [VIS, STUB, read('i18n.js'), read('risk-score.js'), read('content.js')]) await p.addScriptTag({ content: src });
    const day = () => p.evaluate((k) => ((window.__store.exposureLog || {})['site.test'] || {})[k] || null, TODAY);
    return { c, p, shadow, day };
  };

  // A: flagged page — periodic flush, hidden flush, no accrual while hidden, pagehide flush, shadow log
  let { c, p, shadow, day } = await open(GAME);
  await p.clock.runFor(16000);
  let d = await day();
  chk('A1 periodic 15 s flush writes flaggedVisibleMs under the LOCAL date', !!d && about(d.flaggedVisibleMs, 15000) && d.flagged === 1, JSON.stringify(d));
  await p.clock.runFor(4000);
  await p.evaluate(() => window.__setVis('hidden'));
  d = await day();
  chk('A2 visibilitychange->hidden flushes at once (20 s total)', about(d.flaggedVisibleMs, 20000), d.flaggedVisibleMs);
  const afterHide = d.flaggedVisibleMs;
  await p.clock.runFor(60000);
  d = await day();
  chk('A3 no accrual while hidden (60 s later, unchanged)', d.flaggedVisibleMs === afterHide, d.flaggedVisibleMs);
  await p.evaluate(() => window.__setVis('visible'));
  await p.clock.runFor(5000);
  await p.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
  d = await day();
  chk('A4 visible again + pagehide flush (25 s total)', about(d.flaggedVisibleMs, 25000), d.flaggedVisibleMs);
  chk('A5 flagged counted once for the page', d.flagged === 1, d.flagged);
  chk('A6 shadow risk score logged: 1 load, zero baseline -> 38 (freq 8 + trend 30 + ~0.4 duration), tier 1', shadow.length >= 1 && /\(tier 1\)/.test(shadow[0]) && shadow[0].includes('site.test'), shadow[0]);
  chk('A7 shadow log deduped (duration nudges the score < 1 point, so one line)', shadow.length === 1, shadow.length);
  await c.close();

  // B: unflagged page — nothing recorded, nothing logged
  ({ c, p, shadow, day } = await open(NEUTRAL));
  await p.clock.runFor(40000);
  d = await day();
  chk('B1 unflagged page: no exposure entry, no visible time', d === null, JSON.stringify(d));
  chk('B2 unflagged page: no shadow log', shadow.length === 0, shadow.length);
  await c.close();

  // C: SPA route change — the old route's time is flushed, a non-flagged route accrues nothing,
  // a flagged route starts a fresh stretch and a fresh 'flagged' count
  ({ c, p, shadow, day } = await open(GAME));
  await p.clock.runFor(5000);
  await p.evaluate(() => { document.getElementById('c').remove(); document.title = 'Home'; history.pushState({}, '', '/other'); });
  d = await day();
  chk('C1 route change flushes the old route (5 s)', about(d.flaggedVisibleMs, 5000), d.flaggedVisibleMs);
  await p.clock.runFor(40000);
  const afterRoute = d.flaggedVisibleMs;
  d = await day();
  chk('C2 unflagged new route accrues nothing', d.flaggedVisibleMs === afterRoute && d.flagged === 1, JSON.stringify(d));
  await p.evaluate(() => {
    const cv = document.createElement('canvas'); cv.style.cssText = 'width:1200px;height:650px;display:block'; document.body.appendChild(cv);
    document.title = 'Mega Slots'; history.pushState({}, '', '/third');
  });
  await p.clock.runFor(16000);
  d = await day();
  chk('C3 flagged new route: new stretch + second flagged count', d.flaggedVisibleMs > 5000 && d.flaggedVisibleMs <= 21000 && d.flagged === 2, JSON.stringify(d));
  await c.close();

  // D: bfcache — time spent in the cache is not credited
  ({ c, p, shadow, day } = await open(GAME));
  await p.clock.runFor(3000);
  await p.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await p.clock.runFor(60000);
  await p.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await p.clock.runFor(15000);
  d = await day();
  chk('D1 bfcache: 60 s in the cache not credited (3 s before + <= 15 s after restore)', d.flaggedVisibleMs > 3000 && d.flaggedVisibleMs <= 18000, d.flaggedVisibleMs);
  await c.close();

  await browser.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
