// Synthetic content.js tests: real content.js + i18n.js injected into route-served pages
// (http://*.test) with a stubbed `chrome` API. Covers canvas-game detection (identity + canvas
// path, attribute path, iframes and the fallback badge). Run: node tests/synthetic.test.js
const { chromium } = require(require('path').join(__dirname, '..', 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs');
const STUB = `window.chrome={storage:{local:{get:(k,cb)=>cb({}),set:(o,cb)=>cb&&cb()}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const i18n = fs.readFileSync(require('path').join(__dirname, '..', 'extension', 'i18n.js'), 'utf8');
const content = fs.readFileSync(require('path').join(__dirname, '..', 'extension', 'content.js'), 'utf8');
const exposureLog = fs.readFileSync(require('path').join(__dirname, '..', 'extension', 'exposure-log.js'), 'utf8');

// responsive canvas like the real game: keeps 16:9, fits the window
const FIT = `<script>function fit(){var c=document.getElementById('canvas');var w=Math.min(window.innerWidth,window.innerHeight*16/9);c.style.width=w+'px';c.style.height=(w*9/16)+'px';c.width=Math.round(w);c.height=Math.round(w*9/16);}window.addEventListener('resize',fit);fit();</script>`;
const page = (title, body, head = '', htmlAttrs = '') => `<!doctype html><html ${htmlAttrs}><head><meta charset="utf-8"><title>${title}</title>${head}</head><body style="margin:0">${body}</body></html>`;
const gameBody = `<div id="wrap"><div id="webglContent"><div id="gameContainer"><canvas id="canvas" width="813" height="459" style="width:813px;height:459px"></canvas></div></div></div>`;

const cases = [
  { name: 'T1 real case (JPSC Casino, bare #canvas in #gameContainer)', host: 'jpsc.test', html: page('JPSC Casino', gameBody + FIT, '', 'id="JPSCCasino"'), expect: true },
  { name: 'T2a responsive, viewport 1280x720', host: 'jpsc.test', html: page('JPSC Casino', gameBody + FIT), vp: [1280, 720], expect: true },
  { name: 'T2b responsive, viewport shrunk 700x420 (DevTools docked)', host: 'jpsc.test', html: page('JPSC Casino', gameBody + FIT), vp: [700, 420], expect: true },
  { name: 'T3a bare canvas fills viewport, title "Mega Slots"', host: 'a.test', html: page('Mega Slots', '<canvas id="c" style="width:1200px;height:650px;display:block"></canvas>'), vp: [1280, 720], expect: true },
  { name: 'T3b bare small canvas, title "Mega Slots"', host: 'a.test', html: page('Mega Slots', '<p>hi</p><canvas id="c" style="width:300px;height:200px"></canvas>'), vp: [1280, 720], expect: false },
  { name: 'T4 FP: casino news + Chart.js-style canvas #myChart 600x300', host: 'news.test', html: page('Casino revenue hits record high', '<canvas id="myChart" style="width:600px;height:300px"></canvas>'), vp: [1280, 720], expect: false },
  { name: 'T4b FP fix: casino news + full-width 1200x400 chart (aspect 3:1) must NOT qualify', host: 'news.test', html: page('Casino revenue hits record high', '<canvas id="revenueChart" style="width:1200px;height:400px;display:block"></canvas>'), vp: [1280, 720], expect: false },
  { name: 'T3c portrait 9:16 bare canvas game (mobile-style), title "Lucky Slots"', host: 'a.test', html: page('Lucky Slots', '<canvas id="c" style="width:405px;height:720px;display:block"></canvas>'), vp: [1280, 720], expect: true },
  { name: 'T5a identity but no canvas', host: 'b.test', html: page('Casino Royale Slots', '<p>welcome</p>'), expect: false },
  { name: 'T5b game canvas but neutral identity', host: 'chess.test', html: page('Play Chess Online', gameBody), expect: false },
  { name: 'T6a hostname slotmate.test + game canvas, neutral title', host: 'slotmate.test', html: page('Home', gameBody), expect: true },
  { name: 'T6b hostname slothsanctuary.test + game canvas (must NOT match "sloth")', host: 'slothsanctuary.test', html: page('Home', gameBody), expect: false },
  { name: 'T7a meta description 1 term only', host: 'c.test', html: page('Home', gameBody, '<meta name="description" content="A fun place with a great casino atmosphere">'), expect: false },
  { name: 'T7b meta description "casino casinos" = 1 distinct term', host: 'c.test', html: page('Home', gameBody, '<meta name="description" content="casino casinos casino">'), expect: false },
  { name: 'T7c meta description 2 distinct terms', host: 'c.test', html: page('Home', gameBody, '<meta name="description" content="Play casino games and free slots">'), expect: true },
  { name: 'T11a Vietnamese title (NFC) "Nổ Hũ Đổi Thưởng"', host: 'vn.test', html: page('Nổ Hũ Đổi Thưởng - Game Bài', gameBody), expect: true },
  { name: 'T11b Vietnamese title, DECOMPOSED (NFD)', host: 'vn.test', html: page('Nổ Hũ Đổi Thưởng - Game Bài'.normalize('NFD'), gameBody), expect: true },
  { name: 'T11c Vietnamese meta description NFD, 2 distinct terms', host: 'vn.test', html: page('Trang chủ', gameBody, '<meta name="description" content="' + 'chơi nổ hũ và game bài online'.normalize('NFD') + '">'), expect: true },
  { name: 'T10 title set AFTER load (poll must catch it)', host: 'late.test', html: page('Loading', gameBody + '<script>setTimeout(()=>{document.title="Casino Royale Slots"},4000)</script>'), wait: 8000, expect: true },
];

(async () => {
  const browser = await chromium.launch({ headless: true });
  let failures = 0;
  const run = async (c) => {
    const ctx = await browser.newContext({ viewport: { width: (c.vp || [1280, 720])[0], height: (c.vp || [1280, 720])[1] } });
    const p = await ctx.newPage();
    const logs = [];
    p.on('console', (m) => { if (m.text().includes('canvas-game scan')) logs.push(m.text()); });
    p.on('pageerror', (e) => logs.push('PAGEERROR ' + e.message));
    await p.route('http://*.test/**', (r) => r.fulfill({ contentType: 'text/html', body: c.html }));
    await p.goto(`http://${c.host}/`);
    for (const f of p.frames()) { await f.addScriptTag({ content: STUB }); await f.addScriptTag({ content: i18n }); await f.addScriptTag({ content: exposureLog }); await f.addScriptTag({ content: content }); }
    await p.waitForTimeout(c.wait || 1200);
    const badge = await p.evaluate(() => { const b = document.getElementById('__risk_ext_badge_container'); return b ? b.textContent : null; });
    const got = !!(badge && badge.includes('casino xã hội'));
    const ok = got === c.expect;
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}  (expected ${c.expect}, got ${got})`);
    if (!ok || process.env.VERBOSE) logs.forEach((l) => console.log('      ' + l.slice(0, 400)));
    await ctx.close();
  };
  for (const c of cases) await run(c);

  // T8/T9: iframes
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const p = await ctx.newPage();
  const logs = [];
  p.on('console', (m) => { if (m.text().includes('canvas-game scan')) logs.push(m.text()); });
  await p.route('http://*.test/**', (r) => {
    const u = r.request().url();
    if (u.includes('outer.test')) return r.fulfill({ contentType: 'text/html', body: page('Neutral Page', '<iframe id="f1" src="http://slotframe.test/i1" style="width:600px;height:400px"></iframe><iframe id="f2" src="http://fbgame.test/i2" style="width:600px;height:400px"></iframe><iframe id="f3" src="http://plain.test/i3" style="width:300px;height:100px"></iframe>') });
    if (u.includes('slotframe.test')) return r.fulfill({ contentType: 'text/html', body: page('Casino Slots', gameBody) });
    if (u.includes('fbgame.test')) return r.fulfill({ contentType: 'text/html', body: page('', '<a class="chipBalance">2960</a>') });
    return r.fulfill({ contentType: 'text/html', body: page('Plain', '<p>nothing</p>') });
  });
  await p.goto('http://outer.test/');
  for (const f of p.frames()) { await f.addScriptTag({ content: STUB }); await f.addScriptTag({ content: i18n }); await f.addScriptTag({ content: exposureLog }); await f.addScriptTag({ content: content }); }
  await p.waitForTimeout(7500);
  const badgeOf = async (needle) => { const f = p.frames().find((x) => x.url().includes(needle)); return f.evaluate(() => { const b = document.getElementById('__risk_ext_badge_container'); return b ? b.textContent : null; }); };
  const b1 = await badgeOf('slotframe.test'), b2 = await badgeOf('fbgame.test'), b3 = await badgeOf('plain.test');
  const iframeLogs = (h) => logs.filter((l) => l.includes(`frame: iframe, host: ${h}`));
  const chk = (name, cond) => { if (!cond) failures++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); };
  chk('T8a iframe with casino title + game canvas does NOT qualify (top-frame-only identity path)', !b1);
  chk('T8b that iframe logs its non-qualifying result exactly ONCE despite ~2 poll ticks (dedupe): ' + iframeLogs('slotframe.test').length, iframeLogs('slotframe.test').length === 1);
  chk('T8c ...and (background stub returns nothing) the log says identity was not fetched', iframeLogs('slotframe.test')[0] && iframeLogs('slotframe.test')[0].includes('not fetched yet'));
  chk('T8d ...and separates the canvas verdict from the path verdict: canvas game YES, path "no — missing page identity"', (iframeLogs('slotframe.test')[0]||'').includes('canvas game: YES') && (iframeLogs('slotframe.test')[0]||'').includes('path verdict: no — missing page identity'));
  chk('T9  iframe attribute path (chipBalance) still qualifies + badge', !!(b2 && b2.includes('casino xã hội')));
  chk('T9b plain iframe with no canvas stays silent: ' + iframeLogs('plain.test').length + ' logs', iframeLogs('plain.test').length === 0 && !b3);
  await browser.close();
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILURE(S)`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
