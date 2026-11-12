// content.js text decisions on hand-made classifier results (no model): the P141 combined gambling
// score 1 - P(non_gambling) and the badges the full softmax (P140) makes reachable again (borderline,
// clean). Real content.js + i18n.js with a stubbed chrome, like synthetic.test.js.
// Run: node tests/text-decision.test.js
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(__dirname, '..', 'training', 'collector', 'node_modules', 'playwright'));
const STUB = `window.chrome={storage:{local:{get:(k,cb)=>cb({}),set:(o,cb)=>cb&&cb()}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const i18n = fs.readFileSync(path.join(__dirname, '..', 'extension', 'i18n.js'), 'utf8');
const content = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8');
const exposureLog = fs.readFileSync(path.join(__dirname, '..', 'extension', 'exposure-log.js'), 'utf8');
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('http://t.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><title>t</title></head><body></body></html>' }));
  await page.goto('http://t.test/');
  for (const src of [STUB, i18n, exposureLog, content]) await page.addScriptTag({ content: src });

  const r = await page.evaluate(() => {
    // Full softmax result in the worker's shape (labels sorted by score).
    const res = (seq, op, soc, neu) => {
      const pairs = [['gambling_operator', op], ['social_casino', soc], ['non_gambling', neu]].sort((a, b) => b[1] - a[1]);
      return { sequence: seq, labels: pairs.map((p) => p[0]), scores: pairs.map((p) => p[1]) };
    };
    const split = res('Weekly rewards for loyal members', 0.5, 0.4, 0.1); // no keyword
    const splitG = gamblingReadingOf(split);
    const clean = res('Our library opens at nine every weekday morning', 0.05, 0.05, 0.9);
    const borderline = res('Members earn points on every purchase this week', 0.3, 0.2, 0.5);
    const kw = res('Play poker tonight with friends online', 0.3, 0.2, 0.5); // keyword path, score 0.5
    const winnerOnly = { sequence: 'x y z w', labels: ['gambling_operator'], scores: [0.6] }; // pre-P140 shape
    const badge = (results) => {
      renderBadges(aggregate(results), null, decideTextFlag(results), null, 0, 'en', new Set(), () => {});
      const b = document.getElementById('__risk_ext_badge_container');
      return b ? b.textContent : null;
    };
    return {
      splitG,
      splitFlag: decideTextFlag([split]),
      // Both scores between FLAG (0.45) and HIGH (0.55 since R113), no keyword: neither qualifies.
      oneLabelTwoSegments: decideTextFlag([res('a b c d', 0.45, 0.05, 0.5), res('e f g h', 0.3, 0.22, 0.48)]),
      winnerOnlyG: gamblingReadingOf(winnerOnly),
      kwFlag: decideTextFlag([kw]),
      kwPair: decideTextFlag([kw, res('Poker night returns next Friday again', 0.3, 0.2, 0.5)]),
      cleanBadge: badge([clean]),
      // R144: only a downloadable model gets the toolbar instruction; other failures a plain note.
      notes: (() => {
        renderBadges(aggregate([clean]), null, null, null, 2, 'en', new Set(), () => {}, undefined, 3);
        return document.getElementById('__risk_ext_badge_container').textContent;
      })(),
      uncheckedOnly: (() => {
        renderBadges(aggregate([clean]), null, null, null, 0, 'vi', new Set(), () => {}, undefined, 1);
        return document.getElementById('__risk_ext_badge_container').textContent;
      })(),
      borderlineBadge: badge([borderline]),
      flaggedBadge: badge([split])
    };
  });

  chk('P141 op 0.50 / social 0.40 / neutral 0.10 -> score 0.90, label = higher gambling label', Math.abs(r.splitG.score - 0.9) < 1e-9 && r.splitG.label === 'gambling_operator', JSON.stringify(r.splitG));
  chk('P141 ...flags the page ALONE without a keyword (per-label logic needed one)', !!r.splitFlag && Math.abs(r.splitFlag.score - 0.9) < 1e-9, JSON.stringify(r.splitFlag));
  chk('one qualifying segment each, no keyword and < HIGH -> no flag (2-segment rule counts segments)', r.oneLabelTwoSegments === null, JSON.stringify(r.oneLabelTwoSegments));
  chk('missing neutral (winner-only shape) sums gambling labels instead of reading neutral as 0', Math.abs(r.winnerOnlyG.score - 0.6) < 1e-9, JSON.stringify(r.winnerOnlyG));
  chk('keyword path: one segment at 0.50 + "poker" qualifies but does not flag alone', r.kwFlag === null);
  chk('keyword path: two such segments flag the page', !!r.kwPair, JSON.stringify(r.kwPair));
  chk('clean page -> "no gambling content detected" badge (P140 makes it reachable; wording R146)', !!r.cleanBadge && /no gambling content detected/i.test(r.cleanBadge) && r.cleanBadge.includes('10%'), r.cleanBadge);
  chk('clean badge has no "top:" (R142)', !!r.cleanBadge && !r.cleanBadge.includes('top:'), r.cleanBadge);
  chk('R144 2 needing a download -> toolbar instruction; 3 others -> "could not be checked"',
    r.notes.includes('2 segments need on-device translation') && r.notes.includes('toolbar icon') && r.notes.includes('3 segments could not be checked'), r.notes);
  chk('R144 only failed/unsupported segments -> plain VI note, no toolbar instruction',
    r.uncheckedOnly.includes('1 đoạn văn bản chưa kiểm tra được') && !r.uncheckedOnly.includes('thanh công cụ') && !r.uncheckedOnly.includes('mức cao nhất'), r.uncheckedOnly);
  chk('gambling 0.50 vs neutral 0.50, no keyword -> "borderline" badge', !!r.borderlineBadge && /borderline/i.test(r.borderlineBadge), r.borderlineBadge);
  chk('flagged badge shows the combined score (90%)', !!r.flaggedBadge && r.flaggedBadge.includes('90%') && /gambling operator/i.test(r.flaggedBadge), r.flaggedBadge);

  await browser.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
