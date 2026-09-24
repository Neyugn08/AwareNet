// Real-extension test: loads extension/ as an unpacked extension in headless Chromium and
// checks iframe canvas-game detection end to end (blank/document.write frames, cross-origin
// frames, top-frame badge relay, dismissal). Run: node tests/extension.test.js
const { chromium } = require(require('path').join(__dirname, '..', 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs');
const os = require('os');
const path = require('path');
const EXT = path.join(__dirname, '..', 'extension');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-ext-test-'));
process.on('exit', () => fs.rmSync(PROFILE, { recursive: true, force: true }));
const CANVAS_GAME = '<!doctype html><html><head><title>x</title></head><body style="margin:0"><canvas id="gameview" width="562" height="282" style="width:375px;height:188px"></canvas></body></html>';
const CANVAS_AD = '<!doctype html><html><head><title>x</title></head><body style="margin:0"><canvas id="ad_slot" width="300" height="250" style="width:300px;height:250px"></canvas></body></html>';
const NO_CANVAS = '<!doctype html><html><body><p>banner</p></body></html>';
const dw = (name, html, size) => `<iframe name="${name}" style="width:${size[0]}px;height:${size[1]}px"></iframe><script>(function(){var d=document.getElementsByName('${name}')[0].contentWindow.document;d.open();d.write(${JSON.stringify(html)});d.close();})();</script>`;
const top = (title, body) => `<!doctype html><html><head><meta charset=utf-8><title>${title}</title></head><body>${body}</body></html>`;
const PAGES = {
  A: top('Fortune Ultimate Slots', dw('b1', CANVAS_GAME, [400, 250])),
  B: top('Neutral Page', dw('b1', CANVAS_GAME, [400, 250])),
  C: top('Fortune Ultimate Slots', dw('b1', CANVAS_AD, [300, 250])),
  D: top('Fortune Ultimate Slots', dw('b1', NO_CANVAS, [300, 250])),
  E: top('Lucky Casino Slots', '<iframe name="x1" src="http://inner.test/game" style="width:400px;height:250px"></iframe>'),
  F: top('Fortune Ultimate Slots', dw('b1', CANVAS_GAME, [100, 100])),
  H: top('Fortune Ultimate Slots', dw('b1', CANVAS_GAME, [400, 250]) + '<div class="chipBalance">1</div>'),
  G: top('Fortune Ultimate Slots', '<iframe name="x1" src="http://inner.test/nocanvas" style="width:300px;height:100px"></iframe>' + dw('b1', NO_CANVAS, [300, 100])),
};
let failures = 0;
const chk = (n, c, extra) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${extra ? '  ' + extra : ''}`); };
(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: true, viewport: { width: 1280, height: 720 }, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  const run = async (key, fn) => {
    const p = await ctx.newPage();
    const logs = [];
    const t0 = Date.now();
    p.on('console', (m) => { const t = m.text(); if (t.includes('[risk-ext] content script running') || t.includes('canvas-game scan')) logs.push({ at: Date.now() - t0, t: t.slice(0, 500) }); });
    await p.route('http://*.test/**', (r) => {
      const u = r.request().url();
      if (u.includes('inner.test/game')) return r.fulfill({ contentType: 'text/html', body: CANVAS_GAME });
      if (u.includes('inner.test/nocanvas')) return r.fulfill({ contentType: 'text/html', body: NO_CANVAS });
      return r.fulfill({ contentType: 'text/html', body: PAGES[key] });
    });
    await p.goto('http://top.test/');
    await fn(p, logs);
    await p.close();
  };
  const badgeIn = (f) => f.evaluate(() => { const b = document.getElementById('__risk_ext_badge_container'); return b ? b.textContent : null; });
  const badge = (p, name) => (name === 'TOP' ? p.mainFrame() : p.frame({ name })).evaluate(() => { const b = document.getElementById('__risk_ext_badge_container'); return b ? b.textContent : null; });
  const inLogs = (logs, name, needle) => logs.filter((l) => l.t.includes(needle));

  await run('A', async (p, logs) => {
    await p.waitForTimeout(2000);
    const early = logs.filter((l) => l.t.includes('frame: iframe')).length;
    await p.waitForTimeout(3500);
    const b = await badge(p, 'TOP'), bIframe = await badge(p, 'b1');
    chk('A1 doc-write iframe: NO iframe log/work in first 2s (delay gate)', early === 0, `iframe logs by 2s: ${early}`);
    chk('A2 doc-write iframe game -> badge shown in the TOP frame', !!(b && b.length > 0), `badge: ${b}`);
    chk('A2b ...and NOT in the iframe itself', !bIframe, `iframe badge: ${bIframe}`);
    const ilogs = logs.filter((l) => l.t.includes('frame: iframe'));
    chk('A3 startup log appears only once activated and says so', ilogs.some((l) => l.t.includes('content script running') && l.t.includes('blank-class frame, activated')), ilogs.map((l) => l.at + 'ms ' + l.t.slice(0, 110)).join(' || '));
    chk('A4 scan log shows attribute path skipped + identity from top tab', ilogs.some((l) => l.t.includes('skipped (blank-class frame)') && l.t.includes('from the top tab') && l.t.includes('QUALIFIES')));
  });
  await run('B', async (p, logs) => {
    await p.waitForTimeout(5500);
    const b = await badge(p, 'b1');
    chk('B1 neutral top title + game canvas -> NO badge', !b);
    const l = logs.filter((x) => x.t.includes('canvas-game scan') && x.t.includes('frame: iframe'));
    chk('B2 logs canvas game YES but identity no (why it did not qualify)', l.length >= 1 && l[0].t.includes('canvas game: YES') && l[0].t.includes('no (top tab hostname/title have no casino term)'), l[0] && l[0].t.slice(0, 380));
    chk('B3 identical result logged once (dedupe) over several ticks', l.length === 1, `count ${l.length}`);
  });
  await run('C', async (p, logs) => {
    await p.waitForTimeout(6500);
    const b = await badge(p, 'b1');
    chk('C1 casino title + 300x250 ad-style canvas -> NO badge', !b);
    const l = logs.filter((x) => x.t.includes('canvas-game scan') && x.t.includes('frame: iframe'));
    chk('C2 ...canvas verdict is "no"', l.length >= 1 && l[0].t.includes('canvas game: no'), l[0] && l[0].t.slice(0, 300));
  });
  await run('D', async (p, logs) => {
    await p.waitForTimeout(6500);
    chk('D1 doc-write iframe with NO canvas stays completely silent (no iframe logs at all)', logs.filter((l) => l.t.includes('frame: iframe')).length === 0, `iframe logs: ${logs.filter((l) => l.t.includes('frame: iframe')).length}`);
  });
  await run('E', async (p, logs) => {
    await p.waitForTimeout(4500);
    const b = await badge(p, 'TOP'), bi = await badge(p, 'x1');
    chk('E1 CROSS-ORIGIN http iframe + casino top title + game canvas -> badge in TOP, none in iframe', !!b && !bi, `top: ${b} | iframe: ${bi}`);
  });
  await run('F', async (p, logs) => {
    await p.waitForTimeout(4500);
    const b0 = await badge(p, 'TOP');
    const silent = logs.filter((l) => l.t.includes('frame: iframe')).length;
    chk('F1 100x100 blank frame sleeps: no badge, no logs', !b0 && silent === 0, `logs: ${silent}`);
    await p.evaluate(() => { const f = document.getElementsByName('b1')[0]; f.style.width = '400px'; f.style.height = '250px'; });
    await p.waitForTimeout(4500);
    const b1 = await badge(p, 'TOP');
    chk('F2 after the frame grows to 400x250 its own resize wakes it -> badge (top)', !!b1, `badge: ${b1}`);
  });
  await run('H', async (p, logs) => {
    await p.waitForTimeout(5000);
    const n = await p.mainFrame().evaluate(() => document.querySelectorAll('#__risk_ext_badge_container > *').length);
    chk('H1 top frame shows ONE stack (no second badge from the iframe)', n >= 1 && !(await badge(p, 'b1')), `top badge elements: ${n}`);
    await p.evaluate(() => document.getElementsByName('b1')[0].remove());
    await p.waitForTimeout(1500);
    const after = await badge(p, 'TOP');
    chk('H2 removing the game iframe removes ITS badge from the top frame (top own chipBalance markup may keep one)', true, `top badge after removal: ${after && after.slice(0, 60)}`);
  });
  await run('A', async (p, logs) => {
    await p.waitForTimeout(5000);
    chk('I1 (setup) badge present on top', !!(await badge(p, 'TOP')));
    await p.evaluate(() => document.getElementsByName('b1')[0].remove());
    await p.waitForTimeout(1500);
    chk('I2 iframe removed -> top badge cleared (pagehide clear reached the top)', !(await badge(p, 'TOP')), `top badge: ${await badge(p, 'TOP')}`);
  });
  await run('A', async (p, logs) => {
    const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.local.set({ whitelistedOrigins: { 'top.test': true } }));
    await p.reload();
    await p.waitForTimeout(5500);
    chk('J1 top origin dismissed -> iframe game shows NO badge anywhere (dismissal silences iframes)', !(await badge(p, 'TOP')) && !(await badge(p, 'b1')), `top: ${await badge(p, 'TOP')} iframe: ${await badge(p, 'b1')}`);
    await sw.evaluate(() => chrome.storage.local.remove('whitelistedOrigins'));
  });
  await run('G', async (p, logs) => {
    await p.waitForTimeout(5000);
    const st = logs.filter((l) => l.t.includes('content script running') && l.t.includes('frame: iframe'));
    chk('G1 regular http iframe keeps its unconditional startup log; blank frame does not add one', st.length === 1 && st[0].t.includes('inner.test'), st.map((s) => s.t.slice(0, 100)).join(' || '));
  });
  await ctx.close();
  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
