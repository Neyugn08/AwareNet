// R147: ad false positives from machine-generated text, tracking pixels and icons; and AwareNet's own
// badge text leaking into text extraction. Real content.js + i18n.js with a stubbed chrome (like
// text-decision.test.js); elements are built in the page and checked with evaluateAdCandidate() /
// extractSegments() directly.
// Run: node tests/page-scan.test.js   (CONTENT_JS=<path> runs it against another content.js)
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(__dirname, '..', 'training', 'collector', 'node_modules', 'playwright'));
const STUB = `window.chrome={storage:{local:{get:(k,cb)=>cb({}),set:(o,cb)=>cb&&cb()}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const E = (f) => fs.readFileSync(path.join(__dirname, '..', 'extension', f), 'utf8');
const content = fs.readFileSync(process.env.CONTENT_JS || path.join(__dirname, '..', 'extension', 'content.js'), 'utf8');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

// An 18x18 PNG data URI whose base64 contains a brand-like fragment ("+xyQd12/"), as real ones can.
const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAAACXBIWXMAAA+xyQd12/AAAAAElFTkSuQmCC';

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('http://t.test/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><head><title>Casino Royale – Sòng bạc Hoàng gia (2006)</title></head><body></body></html>' }));
  await page.goto('http://t.test/');
  for (const src of [STUB, E('i18n.js'), E('exposure-log.js'), content]) await page.addScriptTag({ content: src });

  const r = await page.evaluate((ICON) => {
    const make = (html) => { const d = document.createElement('div'); d.innerHTML = html; document.body.appendChild(d); return d.firstElementChild; };
    const q = (el) => evaluateAdCandidate(el.tagName === 'A' ? el.querySelector('img') : el).qualifies;
    const out = {};
    // --- false positives from the live report (shapes reconstructed; the log cut URLs at 80 chars)
    out.icon = q(make(`<a href="https://adclick.g.doubleclick.net/pcs/click?xai=AKAOjs"><img alt="opens in a new window" src="${ICON}"></a>`));
    out.iconSized = q(make(`<a href="https://adclick.g.doubleclick.net/pcs/click"><img alt="opens in a new window" width="18" height="18" src="https://cdn.example/icon.png"></a>`));
    out.floodlight = q(make('<iframe src="https://9240913.fls.doubleclick.net/activityi;src=9240913;type=invmedia;cat=viet;u1=AbcQ12;ord=1" width="1" height="1" style="display:none"></iframe>'));
    // A long random ID that contains a brand-shaped fragment between '-' ("-abcd12-"): R147's
    // per-token rule let it through (no case switch inside "abcd12"); R148 skips the whole segment.
    out.floodlightNoSize = q(make('<iframe src="https://9240913.fls.doubleclick.net/activityi;src=9240913;type=invmedia;cat=viet;gclid=Cj0KCQiA-abcd12-EiwAxYzQwErTyUiOp;ord=1"></iframe>'));
    out.blogger = q(make('<img alt="Banner-in-ha-thanh" src="https://blogger.googleusercontent.com/img/b/R29vZ2xl/AVvXsEgN0lLMdbcdHpbcOG5MxQ-abcd12-ZkPqWxYvBnMlKjHgFdSa/s1600/Banner-in-ha-thanh.jpg">'));
    // --- real gambling ads that must still qualify
    out.altBrand = q(make('<img alt="net88 popup ads" src="https://cdn.example/a.gif">'));
    out.fileBrand = q(make('<img alt="" src="https://cdn.example/images/hi88-banner.gif">'));
    out.anchorHost = q(make('<a href="https://uk88chinhhang.com/promo"><img alt="" src="https://cdn.example/x.jpg"></a>'));
    out.capBrand = q(make('<img alt="Tic88" width="728" height="90" src="https://cdn.example/t.jpg">'));
    out.dataUriAltBrand = q(make(`<img alt="vsbet khuyen mai" width="300" height="250" src="${ICON}">`));
    // Camel-case brands in URLs (R148): R147's per-token case rule rejected these.
    out.sunwinUrl = q(make('<img alt="" src="https://cdn.example/images/SunWin-banner.jpg">'));
    out.hitclubUrl = q(make('<img alt="" width="300" height="250" src="https://cdn.example/HitClub88/khuyen-mai.png">'));
    return out;
  }, ICON);

  // Own UI excluded from extraction: a SPARSE page (one heading+paragraph unit), so the leaf-text
  // tier runs, as on the field-trip film page. Fresh page so the ad elements above don't count.
  await page.goto('http://t.test/');
  for (const src of [STUB, E('i18n.js'), E('exposure-log.js'), content]) await page.addScriptTag({ content: src });
  const ui = await page.evaluate(() => {
    document.body.innerHTML = '<div><div>Góc Phim</div><div>007</div><h1>Casino Royale – Sòng bạc Hoàng gia (2006)</h1><p>Trong bộ phim này, điệp viên James Bond nhận nhiệm vụ.</p></div>';
    renderBadges({ social_casino: { score: 0.4, neutralScore: 0.6 } }, null, null, null, 0, 'en', new Set(), () => {});
    return { badgeShown: !!document.getElementById('__risk_ext_badge_container'), segments: extractSegments() };
  });
  r.badgeShown = ui.badgeShown;
  r.segments = ui.segments;

  chk('FP: base64 "opens in a new window" icon in a doubleclick link is not a gambling ad', r.icon === false);
  chk('FP: 18x18 icon (width/height attributes) is not a gambling ad', r.iconSized === false);
  chk('FP: hidden 1x1 doubleclick Floodlight iframe is not a gambling ad', r.floodlight === false);
  chk('FP: visible Floodlight iframe whose long random param hides "-abcd12-" is not a gambling ad', r.floodlightNoSize === false);
  chk('FP: blogger "Banner-in-ha-thanh" image whose long random path ID hides "-abcd12-" is not a gambling ad', r.blogger === false);
  chk('TP: alt "net88 popup ads" still qualifies', r.altBrand === true);
  chk('TP: file name "hi88-banner.gif" still qualifies', r.fileBrand === true);
  chk('TP: wrapping link "uk88chinhhang.com/promo" still qualifies', r.anchorHost === true);
  chk('TP: alt "Tic88" on a 728x90 creative still qualifies', r.capBrand === true);
  chk('TP: brand in alt still counts when src is a data: URI (300x250)', r.dataUriAltBrand === true);
  chk('TP: camel-case brand in a file name ("SunWin-banner.jpg") qualifies (R148)', r.sunwinUrl === true);
  chk('TP: camel-case brand in a path ("HitClub88/", 300x250) qualifies (R148)', r.hitclubUrl === true);
  const joined = r.segments.join(' | ');
  chk('own badge text is never extracted as page content', r.badgeShown && !/no gambling content|không phát hiện|detected/i.test(joined), joined);
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  await browser.close();
  process.exit(failures ? 1 : 0);
})();
