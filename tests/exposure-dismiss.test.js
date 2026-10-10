// Stubbed-chrome content.js test (like synthetic.test.js) for the per-origin dismiss button on a
// canvas-game-only flag (P137) and local-time exposure-log day keys + pruning (P138).
// Run: node tests/exposure-dismiss.test.js
const R = require('path').join(__dirname, '..');
const { chromium } = require(require('path').join(R, 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs'), os = require('os'), path = require('path');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const STUB = `window.__sets=[];window.__store=Object.assign({uiLanguage:'en'},window.__seed||{});window.chrome={storage:{local:{get:(k,cb)=>cb(typeof k==='string'?{[k]:window.__store[k]}:{}),set:(o,cb)=>{window.__sets.push(JSON.parse(JSON.stringify(o)));Object.assign(window.__store,o);cb&&cb()}}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const i18n = fs.readFileSync(path.join(R, 'extension', 'i18n.js'), 'utf8');
const content = fs.readFileSync(path.join(R, 'extension', 'content.js'), 'utf8');
const exposureLog = fs.readFileSync(path.join(R, 'extension', 'exposure-log.js'), 'utf8');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const inject = async (page, seed) => {
    for (const f of page.frames()) {
      if (seed) await f.evaluate((s) => { window.__seed = s; }, seed);
      await f.addScriptTag({ content: STUB }); await f.addScriptTag({ content: i18n }); await f.addScriptTag({ content: exposureLog }); await f.addScriptTag({ content: content });
    }
  };
  const badgeText = (f) => f.evaluate(() => { const b = document.getElementById('__risk_ext_badge_container'); return b ? b.textContent : null; });

  // P137: canvas-game-only flag in the top frame gets the dismiss button
  let c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  let pg = await c.newPage();
  await pg.route('http://*.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><title>Mega Slots</title></head><body style="margin:0"><canvas id="c" style="width:1200px;height:650px;display:block"></canvas></body></html>' }));
  await pg.goto('http://a.test/'); await inject(pg); await pg.waitForTimeout(1200);
  let b = await badgeText(pg.mainFrame());
  chk('C1 canvas-only flag (top frame) shows the per-origin dismiss button', !!b && /social casino game detected/i.test(b) && b.includes("Don't check this site again"), b);
  await pg.click('text=Don\'t check this site again'); await pg.waitForTimeout(300);
  const wl = await pg.evaluate(() => window.__store.whitelistedOrigins);
  chk('C2 clicking it dismisses the TOP hostname', !!wl && Object.keys(wl).join() === 'a.test', JSON.stringify(wl));
  await c.close();

  // P137: iframe fallback badge (relay unanswered) must NOT offer the dismiss button
  c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  pg = await c.newPage();
  await pg.route('http://*.test/**', (r) => {
    if (r.request().url().includes('inner.test')) return r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div class="chipBalance">1</div></body></html>' });
    return r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><title>Neutral</title></head><body><iframe name="g" src="http://inner.test/" style="width:400px;height:300px"></iframe></body></html>' });
  });
  await pg.goto('http://top.test/'); await pg.waitForTimeout(500); await inject(pg); await pg.waitForTimeout(1500);
  const fb = await badgeText(pg.frame({ name: 'g' }));
  chk('C3 iframe fallback badge shown, WITHOUT the dismiss button', !!fb && /social casino game detected/i.test(fb) && !fb.includes("Don't check"), fb);
  await c.close();

  // P138: local-date exposure keys + local-midnight pruning, Asia/Ho_Chi_Minh at 02:00 local (19:00 UTC the day before)
  c = await browser.newContext({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1280, height: 720 } });
  pg = await c.newPage();
  await pg.clock.setFixedTime(new Date('2026-09-26T02:00:00+07:00'));
  await pg.route('http://*.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><title>Mega Slots</title></head><body style="margin:0"><canvas id="c" style="width:1200px;height:650px;display:block"></canvas></body></html>' }));
  await pg.goto('http://d.test/');
  await inject(pg, { exposureLog: { 'd.test': { '2026-08-20': { flagged: 9, adsRemoved: 0 }, '2026-08-28': { flagged: 2, adsRemoved: 0 }, '2026-09-25': { flagged: 1, adsRemoved: 0 } } } });
  await pg.waitForTimeout(1200);
  const log = await pg.evaluate(() => window.__store.exposureLog && window.__store.exposureLog['d.test']);
  const keys = Object.keys(log || {}).sort();
  chk('D1 flag at 02:00 local on 09-26 is filed under 2026-09-26 (UTC would say 09-25)', !!log && log['2026-09-26'] && log['2026-09-26'].flagged === 1, JSON.stringify(log));
  chk('D2 older-than-30-days entry pruned, recent ones kept', !keys.includes('2026-08-20') && keys.includes('2026-08-28') && keys.includes('2026-09-25'), keys.join(','));
  await c.close(); await browser.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
