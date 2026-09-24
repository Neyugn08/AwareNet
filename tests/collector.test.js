// Collector tests: automated.js's URL handling and per-URL isolation, against a local HTTP server.
// Never touches training/data (visitUrl() returns the snapshot; only main() writes files).
// Run: node tests/collector.test.js
const path = require('path');
const http = require('http');
const collectorDir = path.join(__dirname, '..', 'training', 'collector');
const { chromium } = require(path.join(collectorDir, 'node_modules', 'playwright'));
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { normalizeUrl, visitUrl, NAV_TIMEOUT_MS } = require(path.join(collectorDir, 'automated.js'));
const { openSecurePage, prepareTranslatorInPage, needsTranslation, detectSourceLanguage, textForDetection } = require(path.join(collectorDir, 'translate.js'));

// A dropped import (R62 removed interactive.js's `chromium` require) only fails when main() runs,
// and `node --check` cannot see it. Flags a module used as `name.` / `name(` without a require().
const STDLIB_AND_PLAYWRIGHT = ['chromium', 'fs', 'os', 'path', 'readline'];
function findMissingImports(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  return STDLIB_AND_PLAYWRIGHT.filter((name) => {
    const used = new RegExp(`(^|[^\\w.$])${name}\\s*[.(]`).test(code);
    const declared = new RegExp(`(const|let|var)\\s+(\\{[^}]*\\b${name}\\b[^}]*\\}|${name})\\s*=\\s*require`).test(code);
    return used && !declared;
  });
}

let failures = 0;
const chk = (n, c, extra) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${extra ? '  ' + extra : ''}`); };

const html = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
const hits = {};
const server = http.createServer((req, res) => {
  hits[req.url] = (hits[req.url] || 0) + 1;
  const send = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
  // A: a "previous site" whose delayed redirect fires after the settle delay + capture (~3.3 s).
  if (req.url === '/a') return send(html('Site A', '<h1>Site A welcome page</h1><p>Some words to make a segment here.</p><script>setTimeout(function(){location.href="/c"},3600)</script>'));
  // B: the next site, slow enough (2.5 s) to still be loading when A's redirect fires.
  if (req.url === '/b') return setTimeout(() => send(html('Site B', '<h1>Site B welcome page</h1><p>Different words to make a segment here.</p>')), 2500);
  if (req.url === '/c') return send(html('Site C', '<p>redirect target</p>'));
  if (req.url === '/hang') return; // never answers: goto() must give up on its own timeout
  res.writeHead(404); res.end();
});

(async () => {
  // normalizeUrl: bare domains get https://, explicit schemes are untouched.
  const urlCases = { 'yabet.com': 'https://yabet.com', 'www.zeturf.fr': 'https://www.zeturf.fr', 'https://a.com/x': 'https://a.com/x', 'http://b.com': 'http://b.com', 'HTTPS://C.com': 'HTTPS://C.com', 'd.com:8080/path': 'https://d.com:8080/path' };
  const bad = Object.entries(urlCases).filter(([i, e]) => normalizeUrl(i) !== e);
  chk(`N1 normalizeUrl: ${Object.keys(urlCases).length} cases`, bad.length === 0, bad.map(([i]) => i).join(','));

  // Imports: every collector/labeler script declares what it uses.
  const scripts = [
    ...['automated.js', 'extract.js', 'interactive.js', 'translate.js'].map((f) => path.join(collectorDir, f)),
    path.join(collectorDir, '..', 'label_cli.js')
  ];
  const missing = scripts.map((f) => [path.basename(f), findMissingImports(fs.readFileSync(f, 'utf8'))]).filter(([, m]) => m.length);
  chk('I1 no collector script uses an undeclared chromium/fs/os/path/readline', missing.length === 0, JSON.stringify(missing));
  const broken = fs.readFileSync(path.join(collectorDir, 'interactive.js'), 'utf8').replace("const { chromium } = require('playwright');", '');
  chk('I2 ...and the check does catch the R62 bug (interactive.js without its chromium import)', findMissingImports(broken).includes('chromium'));

  // translate.js source-language detection (local: Playwright's Chromium has no LanguageDetector).
  const langCases = {
    'vi (specific letters)': ['Xin chào các bạn, chúc mừng năm mới', 'vi'],
    'vi (decomposed / NFD)': ['Nổ Hũ Đổi Thưởng'.normalize('NFD'), 'vi'],
    'vi (phrase with shared accents only)': ['SÒNG BÀI evolution Go88 pragmatic ezugi vivo', 'vi'],
    'vi (short brand, shared accents only)': ['UK88 Giáng Sinh Rinh Quà', 'vi'],
    'vi (alt text inside <img> markup)': ['<img> alt="Go88 chính hãng" title="" src="/images/banner-dsth.png?v=27.0.4"', 'vi'],
    fi: ['Bonuksen kierrätysvaatimus on 40x ja voit pelata ilman talletusta', 'fi'],
    et: ['Kasutame küpsiseid teie sirvimiskogemuse parandamiseks ja sisu esitamiseks', 'et'],
    sk: ['Najlepšia ponuka na jednej adrese. Registrácia je bezpečná a jednoduchá', 'sk'],
    'ru (Cyrillic with a Latin brand)': ['Букмекерская контора BETCITY — Ставки на спорт online', 'ru'],
    th: ['เว็บพนันออนไลน์ที่ดีที่สุด สมัครวันนี้รับโบนัส', 'th'],
    si: ['ජාතික ලොතරැයි මණ්ඩලයේ නව සාමාන්‍යාධිකාරීතුමන්ගේ පත් වීම', 'si'],
    el: ['Το καλύτερο διαδικτυακό καζίνο με μπόνους καλωσορίσματος', 'el'],
    de: ['Das beste Online-Casino mit Willkommensbonus und Freispielen für neue Spieler', 'de'],
    sv: ['Din guide till casino online i Sverige, här hittar du allt som är värt att veta', 'sv']
  };
  const langBad = Object.entries(langCases).filter(([, [text, want]]) => detectSourceLanguage(text) !== want).map(([k, [text]]) => `${k}=${detectSourceLanguage(text)}`);
  chk(`D1 detectSourceLanguage: ${Object.keys(langCases).length} cases (Vietnamese rules, scripts, Finnish/Estonian/Slovak that franc got wrong)`, langBad.length === 0, langBad.join(', '));
  const keepAsIs = ['Stake Best For Fast Payouts ⭐ 4.4/5 200% Bonus Upto ₹25,000', 'It’s “great” – really… ™', 'Plain English text here', '<img> alt="banner" title="" src="/x/ü.png"', '<a> href="https://x.com/é" rel="sponsored"'];
  chk('D2 needsTranslation: symbols/emoji/typographic punctuation/ASCII markup need no translation', keepAsIs.every((t) => !needsTranslation(t)), keepAsIs.filter(needsTranslation).join(' | '));
  chk('D3 needsTranslation: any non-ASCII letter does', ['Xin chào', 'Kierrätys', 'Ставки', '<img> alt="Go88 chính hãng" title="" src="a.png"'].every(needsTranslation));
  chk('D4 textForDetection: markup -> alt+title only; plain text untouched', textForDetection('<img> alt="Go88 chính hãng" title="" src="/i/a.png?v=1"') === 'Go88 chính hãng' && textForDetection('Hello <b>x</b>') === 'Hello <b>x</b>');

  // translate.js main(), end to end against a THROWAWAY data dir and profile (never the real ones). What
  // it asserts holds whether or not the browser can download models: text that needs no translation is
  // written, the run always finishes (no hang), and a failed download says so and exits non-zero.
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'translate-e2e-'));
    fs.mkdirSync(path.join(tmp, 'data')); fs.mkdirSync(path.join(tmp, 'home'));
    const raw = [
      { url: 'https://a.test/', title: 'A', segments: ['Welcome to our casino, sign up today for a big bonus', 'Stake Best For Fast Payouts ⭐ 4.4/5 200% Bonus Upto ₹25,000'], adSignals: [{ label: 'x', sequence: '<img> alt="net88 popup" title="" src="/a.png">' }], source: 'automated' },
      { url: 'https://b.test/', title: 'B', segments: ['Nhà cái uy tín, nạp tiền nhanh, rút tiền trong 5 phút'], adSignals: [], source: 'automated' }
    ];
    fs.writeFileSync(path.join(tmp, 'data', 'collected_raw.jsonl'), raw.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const realRaw = path.join(collectorDir, '..', 'data', 'collected_raw.jsonl');
    const realBefore = fs.existsSync(realRaw) ? fs.statSync(realRaw).mtimeMs : null;
    const realTranslatedBefore = fs.existsSync(path.join(collectorDir, '..', 'data', 'translated.jsonl'));
    const t1 = Date.now();
    const run = spawnSync(process.execPath, [path.join(collectorDir, 'translate.js'), '--headless', '--channel=chromium'], {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, HOME: path.join(tmp, 'home'), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright'), RISK_EXT_DATA_DIR: path.join(tmp, 'data'), RISK_EXT_STALL_MS: '12000' }
    });
    const out = `${run.stdout}${run.stderr}`;
    const rows = fs.existsSync(path.join(tmp, 'data', 'translated.jsonl')) ? fs.readFileSync(path.join(tmp, 'data', 'translated.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    chk('M1 translate.js writes the 3 no-translation rows (plain English, symbols-only, ASCII markup) unchanged', rows.filter((r) => r.lang === 'en' && r.translatedText === r.originalText).length === 3, `rows: ${rows.length}`);
    const viRow = rows.find((r) => r.lang === 'vi');
    chk('M2 the Vietnamese text is either translated (models work here) or reported as a stalled download with exit 1 (nothing half-written)',
      viRow ? viRow.translatedText !== viRow.originalText : (run.status === 1 && /no model download progress/.test(out)), viRow ? `translated: ${viRow.translatedText}` : `exit ${run.status}`);
    chk('M3 it finishes on its own (no hang) and the run never wrote to the real training/data',
      run.status !== null && Date.now() - t1 < 85000 && (realBefore === null || fs.statSync(realRaw).mtimeMs === realBefore) && fs.existsSync(path.join(collectorDir, '..', 'data', 'translated.jsonl')) === realTranslatedBefore, `${((Date.now() - t1) / 1000).toFixed(1)}s`);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });

  chk(`T1 navigation timeout is 5000 ms`, NAV_TIMEOUT_MS === 5000, String(NAV_TIMEOUT_MS));

  // The previous site's late redirect must not cancel the next visit.
  const snapA = await visitUrl(browser, `${base}/a`);
  chk('V1 visits A and captures it', snapA.title === 'Site A' && snapA.segments.length > 0, `title: ${snapA.title}`);
  const snapB = await visitUrl(browser, `${base}/b`);
  chk('V2 the NEXT visit (slow B) is not interrupted by A\'s redirect', snapB.title === 'Site B' && snapB.url.startsWith(`${base}/b`), `title: ${snapB.title}, url: ${snapB.url}`);
  await new Promise((r) => setTimeout(r, 1500)); // past A's redirect time
  chk('V3 A\'s pending redirect never happened (its context was closed): /c hit 0 times', !hits['/c'], `hits: ${hits['/c'] || 0}`);

  // A dead site is abandoned after NAV_TIMEOUT_MS, not 30 s.
  const t0 = Date.now();
  let err = null;
  try { await visitUrl(browser, `${base}/hang`); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  chk('W1 a hanging site rejects with the 5000 ms timeout', !!err && /Timeout 5000ms/.test(err.message), err && err.message.split('\n')[0]);
  chk('W2 ...and takes ~5 s, not 30', elapsed >= 4500 && elapsed < 9000, `${elapsed} ms`);

  // translate.js plumbing (no model needed): the API must exist on the page it uses, and evaluations
  // must carry a user gesture (model downloads require one).
  const blank = await (await browser.newContext()).newPage();
  await blank.goto('about:blank');
  const onBlank = await blank.evaluate(() => ({ secure: self.isSecureContext, api: typeof self.Translator }));
  chk('X1 (control) about:blank is not a secure context and has no Translator: the old translate.js failure', !onBlank.secure && onBlank.api === 'undefined', JSON.stringify(onBlank));
  const tctx = await browser.newContext();
  const tpage = await openSecurePage(tctx);
  const onSecure = await tpage.evaluate(() => ({ secure: self.isSecureContext, tr: typeof self.Translator, det: typeof self.LanguageDetector }));
  chk('X2 openSecurePage(): secure context with Translator + LanguageDetector defined', onSecure.secure && onSecure.tr === 'function' && onSecure.det === 'function', JSON.stringify(onSecure));
  // Model downloads need transient user activation; translate.js relies on page.evaluate() having it.
  const active = await tpage.evaluate(() => navigator.userActivation.isActive);
  chk('X3 page.evaluate() carries user activation (so create() may download a model)', active === true, `isActive=${active}`);
  // On a page where the API is hidden, preparing a translator must report WHY instead of throwing or hanging.
  const bail = await blank.evaluate(prepareTranslatorInPage, 'vi');
  chk('X4 prepareTranslatorInPage on a non-secure page returns a clear error (no throw, no hang)', bail.state === 'error' && /not a secure context/.test(bail.error || ''), JSON.stringify(bail).slice(0, 140));
  await tctx.close();

  await browser.close();
  server.closeAllConnections();
  server.close();
  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
