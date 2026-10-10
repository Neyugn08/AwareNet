// Real-extension test of the gambling hijack revert (background.js). The service worker is shut
// down after ~30 s idle, which wipes in-memory state; the revert target must survive that (P136),
// otherwise the tab is CLOSED instead of reverted. Also the P150 hostname-only matcher on the
// new-tab path (H3/H4). Run: node tests/hijack.test.js
const R = require('path').join(__dirname, '..');
const { chromium } = require(require('path').join(R, 'training', 'collector', 'node_modules', 'playwright'));
const fs = require('fs'), os = require('os'), path = require('path');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const EXT = path.join(R, 'extension');
(async () => {
  // news.test -> hop.test (safe) -> meta-refresh client_redirect to casino88.test (gambling pattern)
  const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-ext-hijack-'));
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  let hopHits = 0;
  const p = await ctx.newPage();
  await p.route('http://*.test/**', (r) => {
    const u = r.request().url();
    if (u.includes('hop.test')) { hopHits++; return r.fulfill({ contentType: 'text/html', body: hopHits === 1 ? '<meta http-equiv="refresh" content="2;url=http://casino88.test/"><p>hop</p>' : '<p>hop page, second visit</p>' }); }
    return r.fulfill({ contentType: 'text/html', body: '<title>x</title><p>page ' + u + '</p>' });
  });
  await p.goto('http://news.test/');
  // Poll (up to 3 s) instead of a fixed 800 ms: the mirror write is async and sometimes landed later
  // (H0 flaked in full runs while the welcome tab was opening; R136).
  let stored = {};
  for (let i = 0; i < 30; i++) {
    await p.waitForTimeout(100);
    stored = await sw.evaluate(() => chrome.storage.session.get(null));
    if (Object.values(stored).includes('http://news.test/')) break;
  }
  chk('H0 safe URL mirrored to chrome.storage.session', Object.values(stored).includes('http://news.test/'), JSON.stringify(stored));
  const closed = new Promise((res) => p.on('close', () => res(true)));
  await p.goto('http://hop.test/').catch(() => {});
  await p.waitForTimeout(700);
  // hop.test is now the committed safe URL; wipe memory the way a service-worker restart does
  const had = await sw.evaluate(() => { const h = lastSafeUrlByTab.size; lastSafeUrlByTab.clear(); return h; });
  console.log('  (in-memory entries wiped:', had, ')');
  const result = await Promise.race([closed, p.waitForTimeout(4000).then(() => false).catch(() => true)]);
  chk('H1 after memory loss, gambling client_redirect REVERTS (tab not closed)', !result && !p.isClosed(), `closed=${result}`);
  if (!p.isClosed()) chk('H2 ...back on the last safe URL', p.url().startsWith('http://hop.test/'), p.url());
  // P150: the new-tab path (onCreatedNavigationTarget) acts on a hostname match alone. The old
  // hostname+PATH regex closed a new tab opened on an ordinary article about poker; the new matcher
  // reads the hostname only, and still closes a tab opened on a gambling host.
  const q = await ctx.newPage();
  await q.route('http://*.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<title>x</title><a id="wiki" target="_blank" href="http://wiki.test/wiki/Poker">poker article</a> <a id="casino" target="_blank" href="http://lucky-casino.test/">casino</a>' }));
  await q.goto('http://reader.test/');
  await q.waitForTimeout(500);
  const openTab = async (sel) => {
    const [tab] = await Promise.all([ctx.waitForEvent('page'), q.click(sel)]);
    const closedP = new Promise((res) => tab.on('close', () => res(true)));
    // The background may close it before this listener is attached: also check isClosed().
    const closed = await Promise.race([closedP, new Promise((res) => setTimeout(() => res(false), 3000))]);
    return { tab, closed: closed || tab.isClosed() };
  };
  const wiki = await openTab('#wiki');
  chk('H3 new tab to an ordinary host with "Poker" in the PATH stays open (P150)', !wiki.closed && !wiki.tab.isClosed(), `closed=${wiki.closed}`);
  const casino = await openTab('#casino');
  chk('H4 new tab to a gambling HOST (lucky-casino) is closed', casino.closed, `closed=${casino.closed}`);

  await ctx.close(); fs.rmSync(PROFILE, { recursive: true, force: true });

  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
