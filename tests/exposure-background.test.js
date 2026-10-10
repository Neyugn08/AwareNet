// Real-extension test of the exposure log written by background.js (P153), the flagged-visit
// dedupe kept by background.js (P152, R117) and ads left out of behavioural exposure (R117).
// Before P153 the pagehide flush was two async storage hops in the page and was lost on reload and
// tab close (live test, R115). Before R117 the dedupe timestamp lived in the page's sessionStorage
// and outlived a reinstall (0 flagged visits for 30 min). Canvas-game pages flag without the model.
// Run: node tests/exposure-background.test.js
const R = require('path').join(__dirname, '..');
const { chromium } = require(require('path').join(R, 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs'), os = require('os'), path = require('path');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x !== undefined ? '  ' + x : ''}`); };
const EXT = path.join(R, 'extension');
// Gambling banner (brand "uk88" + "banner" path) on an otherwise neutral page.
const ADS = '<!doctype html><html><head><title>Film night</title></head><body><h1>Watch tonight</h1><p>Our film club meets on Fridays to watch classic movies together.</p><img src="http://cdn.test/banner/uk88-banner.gif" width="728" height="90"></body></html>';
const GAME = '<!doctype html><html><head><title>Mega Slots</title></head><body style="margin:0"><canvas id="c" style="width:1200px;height:650px;display:block"></canvas></body></html>';

(async () => {
  const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-ext-exposure-'));
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: true, viewport: { width: 1280, height: 720 }, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  await ctx.route('http://*.test/**', (r) => {
    const u = r.request().url();
    if (u.includes('cdn.test')) return r.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') });
    return r.fulfill({ contentType: 'text/html', body: u.includes('ads.test') ? ADS : GAME });
  });
  // Sum over days, so a run across local midnight still passes.
  const host = async (h) => {
    const { exposureLog = {} } = await sw.evaluate(() => chrome.storage.local.get('exposureLog'));
    const days = Object.values(exposureLog[h] || {});
    return { flagged: days.reduce((a, d) => a + (d.flagged || 0), 0), ms: days.reduce((a, d) => a + (d.flaggedVisibleMs || 0), 0), ads: days.reduce((a, d) => a + (d.adsRemoved || 0), 0) };
  };

  let p = await ctx.newPage();
  await p.goto('http://slots.test/');
  await p.waitForTimeout(3000);
  let e = await host('slots.test');
  chk('X1 flagged page counted once', e.flagged === 1, JSON.stringify(e));

  await p.waitForTimeout(3000);
  await p.reload();
  await p.waitForTimeout(1500);
  e = await host('slots.test');
  chk('X2 reload: pagehide flush lands (P153), >= ~5 s visible', e.ms >= 5000, JSON.stringify(e));
  chk('X3 reload within 30 min: flagged still 1 (P152)', e.flagged === 1, JSON.stringify(e));

  const before = e.ms;
  await p.waitForTimeout(4000);
  await p.close({ runBeforeUnload: false });
  await new Promise((r) => setTimeout(r, 1000));
  e = await host('slots.test');
  chk('X4 tab close: pagehide flush lands (P153), +~4 s', e.ms - before >= 3500, `${before} -> ${e.ms}`);

  // A new tab is a new visit: counts again.
  p = await ctx.newPage();
  await p.goto('http://slots.test/');
  await p.waitForTimeout(3000);
  e = await host('slots.test');
  chk('X5 same host in a NEW tab: counted (flagged 2)', e.flagged === 2, JSON.stringify(e));

  // P152 in the background: an SPA route of the same host in the same tab is the same visit
  await p.evaluate(() => history.pushState({}, '', '/other'));
  await p.waitForTimeout(1500);
  e = await host('slots.test');
  chk('X6 SPA route, same tab + host: flagged still 2', e.flagged === 2, JSON.stringify(e));
  // ...and after 30 min it counts again (backdate this tab's mark)
  await sw.evaluate(async () => {
    const all = await chrome.storage.session.get(null);
    for (const [k, v] of Object.entries(all)) if (k.startsWith('flaggedVisitCountedAt:')) { v['slots.test'] -= 31 * 60 * 1000; await chrome.storage.session.set({ [k]: v }); }
  });
  await p.reload();
  await p.waitForTimeout(1500);
  e = await host('slots.test');
  chk('X7 reload 31 min after the last counted visit: counted (flagged 3)', e.flagged === 3, JSON.stringify(e));

  // The live bug (R117): reinstall = extension storage wiped, the tab stays open. Simulated by
  // clearing both storage areas; the page's own sessionStorage is untouched, as in a reinstall.
  await sw.evaluate(async () => { await chrome.storage.local.clear(); await chrome.storage.session.clear(); });
  await p.reload();
  await p.waitForTimeout(1500);
  e = await host('slots.test');
  chk('X8 after a reinstall, the open tab\'s next flagged load is counted (flagged 1)', e.flagged === 1, JSON.stringify(e));
  await p.close();

  // R118: route changes made by the PAGE (its own pushState, main world) are seen by the content
  // script (isolated world), and behavioural tracking follows the CURRENT route: a neutral route of
  // a flagged host accrues no visible time; returning to a game route resumes it, same visit.
  p = await ctx.newPage();
  await p.goto('http://spa.test/play');
  await p.waitForTimeout(3000);
  const badge = () => p.evaluate(() => { const b = document.getElementById('__risk_ext_badge_container'); return b ? b.textContent : null; });
  const b0 = await badge();
  await p.evaluate(() => { document.getElementById('c').remove(); document.title = 'Feed'; history.pushState({}, '', '/feed'); });
  await p.waitForTimeout(500);
  const b1 = await badge();
  chk('S1 page pushState to a neutral route: badge cleared within 0.5 s (Navigation API, not the 1 s poll)', !!b0 && !b1, `before=${!!b0} after=${b1}`);
  const atFeed = await host('spa.test');
  await p.waitForTimeout(8000);
  await p.evaluate(() => { const c = document.createElement('canvas'); c.id = 'c'; c.style.cssText = 'width:1200px;height:650px;display:block'; document.body.appendChild(c); document.title = 'Mega Slots'; history.pushState({}, '', '/play?x=1'); });
  await p.waitForTimeout(3000);
  const back = await host('spa.test');
  chk('S2 8 s on the neutral route of a flagged host: no visible time credited', back.ms - atFeed.ms < 1000, `${atFeed.ms} -> ${back.ms}`);
  chk('S3 back on a game route: flagged again (badge), same visit (flagged 1)', !!(await badge()) && back.flagged === 1, JSON.stringify(back));
  await p.waitForTimeout(4000);
  await p.close({ runBeforeUnload: false });
  await new Promise((r) => setTimeout(r, 1000));
  const end = await host('spa.test');
  chk('S4 game route visible time credited again (+~7 s)', end.ms - back.ms >= 5000, `${back.ms} -> ${end.ms}`);

  // R117: a gambling ad on a neutral page is removed and counted in adsRemoved, but is NOT a
  // flagged visit and accrues no flagged visible time
  p = await ctx.newPage();
  await p.goto('http://ads.test/');
  await p.waitForTimeout(6000);
  const adGone = await p.evaluate(() => !document.querySelector('img[src*="uk88"]'));
  await p.close({ runBeforeUnload: false });
  await new Promise((r) => setTimeout(r, 1000));
  e = await host('ads.test');
  chk('X9 ad-only page: ad removed and adsRemoved logged', adGone && e.ads >= 1, `removed=${adGone} ${JSON.stringify(e)}`);
  chk('X10 ad-only page: no flagged visit, no flagged visible time', e.flagged === 0 && e.ms === 0, JSON.stringify(e));

  await ctx.close(); fs.rmSync(PROFILE, { recursive: true, force: true });
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
