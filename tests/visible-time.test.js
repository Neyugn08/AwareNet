// Stubbed-chrome content.js test (like synthetic.test.js) for Initiative 2 PR-1/PR-2: flagged
// visible time in exposureLog (P142), the shadow-mode risk score log line (P143), the 30-minute
// local fallback's lack of visit dedupe and the background write path (P152/P153). The default
// stub's sendMessage answers undefined, so writes take content.js's local fallback; case F stubs a
// background that answers. The visit dedupe and the real worker: tests/exposure-background.test.js.
// Time is driven
// by Playwright's page.clock; document.visibilityState is emulated with a getter + a dispatched
// visibilitychange. Run: node tests/visible-time.test.js
const R = require('path').join(__dirname, '..');
const { chromium } = require(require('path').join(R, 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs'), path = require('path');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x !== undefined ? '  ' + x : ''}`); };
const read = (f) => fs.readFileSync(path.join(R, 'extension', f), 'utf8');
// __bg: 'ok' = a background that writes and answers {ok, originLog}; 'fail' = answers {ok:false}.
const STUB = `window.__store={uiLanguage:'en'};window.chrome={storage:{local:{get:(k,cb)=>cb(typeof k==='string'?{[k]:window.__store[k]}:{}),set:(o,cb)=>{Object.assign(window.__store,JSON.parse(JSON.stringify(o)));cb&&cb()}}},runtime:{sendMessage:(m,cb)=>{(window.__msgs=window.__msgs||[]).push(m);if(window.__bg==='ok'&&m.type==='RECORD_EXPOSURE'){const{hostname,kind,count}=m.payload;setTimeout(()=>{const log=window.__store.exposureLog||{};const o=applyExposure(log,hostname,kind,count,Date.now());window.__store.exposureLog={...log,[hostname]:o};window.__bgWrites=(window.__bgWrites||0)+1;cb&&cb({ok:true,counted:true,originLog:o})},0);return}if(window.__bg==='fail'&&m.type==='RECORD_EXPOSURE'){setTimeout(()=>cb&&cb({ok:false,error:'x'}),0);return}cb&&cb(undefined)},lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const VIS = `window.__vis='visible';Object.defineProperty(Document.prototype,'visibilityState',{get(){return window.__vis},configurable:true});window.__setVis=(v)=>{window.__vis=v;document.dispatchEvent(new Event('visibilitychange'))};`;
const GAME = '<!doctype html><html><head><title>Mega Slots</title></head><body style="margin:0"><canvas id="c" style="width:1200px;height:650px;display:block"></canvas></body></html>';
const NEUTRAL = '<!doctype html><html><head><title>Garden notes</title></head><body><h1>Tomatoes</h1><p>Water them in the morning and keep the soil moist but not wet.</p></body></html>';
const TODAY = '2026-09-26';
// page.clock.install() also lets time flow in real time between calls: allow a few ms of slack.
const about = (v, ms) => typeof v === 'number' && Math.abs(v - ms) <= 50;

(async () => {
  const browser = await chromium.launch({ headless: true });
  const open = async (html, pre = '') => {
    const c = await browser.newContext({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1280, height: 720 } });
    const p = await c.newPage();
    const shadow = [];
    p.on('console', (m) => { if (m.text().includes('risk score (shadow')) shadow.push(m.text()); });
    await p.clock.install({ time: new Date('2026-09-26T10:00:00+07:00') });
    await p.route('http://*.test/**', (r) => r.fulfill({ contentType: 'text/html', body: html }));
    await p.goto('http://site.test/');
    for (const src of [pre, VIS, STUB, read('i18n.js'), read('exposure-log.js'), read('risk-score.js'), read('content.js')]) if (src) await p.addScriptTag({ content: src });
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
  // a flagged route starts a fresh stretch and is considered again for 'flagged' (the local
  // fallback counts it; with the background, P152 dedupes it — exposure-background.test.js X6)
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
  chk('C3 flagged new route: new stretch + flagged considered again (fallback: 2)', d.flaggedVisibleMs > 5000 && d.flaggedVisibleMs <= 21000 && d.flagged === 2, JSON.stringify(d));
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

  // F: P153 — when the background answers, content.js does not write storage itself
  ({ c, p, shadow, day } = await open(GAME, `window.__bg='ok';`));
  await p.clock.runFor(16000);
  d = await day();
  const f = await p.evaluate(() => ({ msgs: (window.__msgs || []).filter((m) => m.type === 'RECORD_EXPOSURE').map((m) => m.payload.kind), bg: window.__bgWrites }));
  const dd = await p.evaluate(() => (window.__msgs || []).filter((m) => m.type === 'RECORD_EXPOSURE').map((m) => `${m.payload.kind}:${m.payload.dedupe}`));
  chk('F1 writes go to the background as RECORD_EXPOSURE (flagged + flaggedVisibleMs)', f.msgs.includes('flagged') && f.msgs.includes('flaggedVisibleMs'), JSON.stringify(f.msgs));
  chk('F1b only flagged asks the background to dedupe (P152)', dd.includes('flagged:true') && dd.includes('flaggedVisibleMs:false'), JSON.stringify(dd));
  chk('F2 no double write: every log write is the background\'s (flagged 1, ~15 s)', d.flagged === 1 && about(d.flaggedVisibleMs, 15000) && f.bg === f.msgs.length, JSON.stringify(d) + ' bg=' + f.bg);
  chk('F3 shadow risk score still logged from the background\'s originLog', shadow.length === 1 && shadow[0].includes('site.test'), shadow[0]);
  await c.close();
  ({ c, p, shadow, day } = await open(GAME, `window.__bg='fail';`));
  await p.clock.runFor(16000);
  d = await day();
  chk('F4 background answers ok:false -> no local retry (nothing written)', d === null, JSON.stringify(d));
  await c.close();

  await browser.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
