// E1/E2 explainer panel, card v2 (docs/edu_intervention_proposal.txt): the card library's rules (Node), and
// the panel in real content.js with a stubbed chrome (like exposure-dismiss.test.js): trigger
// quoting for canvas / ad / text flags, card matching by category, "Xem thẻ khác", survival across
// rescans, Close, reset on SPA route change, and page text never parsed as HTML.
// Run: node tests/edu-explainer.test.js
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const R = path.join(__dirname, '..');
const { chromium } = require(path.join(R, 'training', 'collector', 'node_modules', 'playwright'));
const read = (f) => fs.readFileSync(path.join(R, 'extension', f), 'utf8');
const { EDU_CARDS, EDU_CATEGORIES, eduCardsFor, orderEduCards, recordEduCardShown, recordEduEvent } = require(path.join(R, 'extension', 'edu-cards.js'));
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x !== undefined ? '  ' + x : ''}`); };

// ---------- Node: card library rules ----------
// Sentence ends: . ! ? before whitespace/end, but not the dots of '...' or of initials ('B.F.').
const sentences = (s) => s.split(/(?<!\.)(?<!(?:^|[\s.])[A-Z])[.!?](?=\s|$)/).filter((x) => x.trim()).length;
// Card v2 (R132, proposal section 5): visible text <= 2 sentences (EN <= 40 words), one efficacy line
// (<= 2 short sentences), "Xem thêm" <= 3 sentences, all in VI + EN, plus icon, source and ref.
const words = (s) => s.trim().split(/\s+/).length;
const badCards = EDU_CARDS.filter((c) =>
  !c.id || !c.source || !c.ref || !c.icon || !c.categories.length || !c.categories.every((k) => EDU_CATEGORIES.includes(k)) ||
  ['vi', 'en'].some((l) => !c.title[l] || !c.text[l] || sentences(c.text[l]) > 2 ||
    !c.efficacy || !c.efficacy[l] || sentences(c.efficacy[l]) > 2 || !c.more || !c.more[l] || sentences(c.more[l]) > 3) ||
  words(c.text.en) > 40);
chk('L1 every card: icon, source + ref, VI+EN title, visible <= 2 sentences (EN <= 40 words), efficacy line, Xem thêm <= 3 sentences', badCards.length === 0, badCards.map((c) => c.id).join(' '));
// R140: a source with words to translate is {en, vi}; nothing Vietnamese may show in the English UI.
const viLetters = /[ạảãầấậẩẫăằắặẳẵđềếệểễồốộổỗơờớợởỡưừứựửữịỉĩọỏụủũỳỵỷỹ]/i;
const sourceOf = (c, l) => (typeof c.source === 'string' ? c.source : c.source && c.source[l]);
const viInEn = EDU_CARDS.filter((c) => !sourceOf(c, 'vi') || !sourceOf(c, 'en') ||
  viLetters.test([c.title.en, c.text.en, c.efficacy.en, c.more.en, sourceOf(c, 'en')].join(' ')));
chk('L1c English card text and source contain no Vietnamese; every source exists in VI and EN', viInEn.length === 0, viInEn.map((c) => c.id).join(' '));
const slotVi = EDU_CARDS.filter((c) => /\bslot\b/i.test(`${c.title.vi} ${c.text.vi} ${c.efficacy.vi} ${c.more.vi}`));
chk('L1b no "slot" in Vietnamese card text (user, R131)', slotVi.length === 0, slotVi.map((c) => c.id).join(' '));
chk('L2 every category has >= 2 cards (so "Xem thẻ khác" has somewhere to go)', EDU_CATEGORIES.every((k) => eduCardsFor(k).length >= 2),
  EDU_CATEGORIES.map((k) => `${k}:${eduCardsFor(k).length}`).join(' '));
chk('L3 first card per category: ad -> ads_economics, social -> social_casino (definition + harm), operator -> loss_chasing (harm first)',
  eduCardsFor('ad')[0].id === 'ads_economics' && eduCardsFor('social')[0].id === 'social_casino' && eduCardsFor('operator')[0].id === 'loss_chasing');
const forbidden = /bạn phải|hãy dừng|cấm|chơi có trách nhiệm|nghiện|you must|gamble responsibly|addict/i;
const preachy = EDU_CARDS.filter((c) => forbidden.test(['vi', 'en'].map((l) => `${c.title[l]} ${c.text[l]} ${c.efficacy[l]} ${c.more[l]}`).join(' ')));
chk('L4 copy rules: no controlling / "responsible gambling" / addiction wording', preachy.length === 0, preachy.map((c) => c.id).join(' '));
const shared = EDU_CARDS.filter((c) => c.categories.includes('social') && c.categories.includes('operator'));
chk('L6 no card is shared between social and operator (each is worded for its category)', shared.length === 0, shared.map((c) => c.id).join(' '));
// R136 (proposal section 6 review notes): huge-number cards are attention HOOKS; their efficacy line must
// carry the lesson, not another number, so the reader keeps the lesson, not just the "wow".
const HOOK_CARDS = ['ads_economics', 'rikvip', 'demo_payouts_social', 'gamblers_fallacy'];
const numberyHooks = HOOK_CARDS.filter((id) => { const c = EDU_CARDS.find((x) => x.id === id); return !c || /\d/.test(c.efficacy.vi + c.efficacy.en); });
chk('L7 hook (huge-number) cards: the arrow line states the lesson, with no number in it', numberyHooks.length === 0, numberyHooks.join(' '));
const order = (cat) => eduCardsFor(cat).map((c) => c.id).join();
chk('L8 series orders (R136: strongest mechanism cards up, hooks between them)',
  order('social') === 'social_casino,random_rewards_social,near_miss_social,demo_payouts_social,decree_147_social,rikvip' &&
  order('operator') === 'loss_chasing,losses_disguised_as_wins,bonus_wagering,near_miss_operator,random_rewards_operator,house_edge,gamblers_fallacy,illusion_of_control' &&
  order('ad') === 'ads_economics,bonus_wagering,rikvip,house_edge', `${order('social')} | ${order('operator')} | ${order('ad')}`);
// E2 rotation (pure)
const ids = (cat, h) => orderEduCards(cat, h).map((c) => c.id);
chk('R1 nothing shown yet -> library order (category\'s defining card first)', ids('social', {}).join() === eduCardsFor('social').map((c) => c.id).join());
let h = recordEduCardShown({}, 'social_casino', 1000);
chk('R2 the card shown last never comes first (no card twice in a row)', ids('social', h)[0] !== 'social_casino', ids('social', h)[0]);
chk('R3 unseen cards come before seen ones', ids('social', h).indexOf('social_casino') === ids('social', h).length - 1);
let all = {};
eduCardsFor('ad').forEach((c, i) => { all = recordEduCardShown(all, c.id, 1000 + i); });
chk('R4 all seen -> least recently shown first', ids('ad', all)[0] === eduCardsFor('ad')[0].id);
chk('R5 the last-shown card is moved back even if it is the least recently shown in this category', ids('operator', { lastShown: Object.fromEntries(eduCardsFor('operator').map((c, i) => [c.id, c.id === 'house_edge' ? 1 : 10 + i])), lastCardId: 'house_edge' })[0] !== 'house_edge');
let st = recordEduEvent({}, 'opened'); st = recordEduEvent(st, 'shown', 'x'); st = recordEduEvent(st, 'shown', 'x'); st = recordEduEvent(st, 'closedFast', 'x'); st = recordEduEvent(st, 'expanded', 'y');
chk('R6 counters: totals + per card (shown, closedFastByCard, expandedByCard; R136)', st.opened === 1 && st.shown.x === 2 && st.closedFast === 1 && st.next === 0 &&
  st.closedFastByCard.x === 1 && st.expanded === 1 && st.expandedByCard.y === 1, JSON.stringify(st));
const ctx = {};
vm.runInNewContext(`${read('i18n.js')}; this.STRINGS = STRINGS;`, ctx);
const eduKeys = Object.keys(ctx.STRINGS.en).filter((k) => k.startsWith('edu_') || k === 'badge_why');
const missingVi = eduKeys.filter((k) => !ctx.STRINGS.vi[k]);
chk('L5 every explainer string exists in VI and EN', eduKeys.length >= 12 && missingVi.length === 0, `keys=${eduKeys.length} missing vi: ${missingVi.join(' ')}`);

// ---------- Browser: the panel ----------
// Storage-backed stub (string or array keys) so rotation history and counters can be read back.
const STUB = `window.__store=Object.assign({},window.__seed||{});window.chrome={storage:{local:{get:(k,cb)=>{const ks=typeof k==='string'?[k]:Array.isArray(k)?k:[];const o={};ks.forEach((x)=>{if(window.__store[x]!==undefined)o[x]=JSON.parse(JSON.stringify(window.__store[x]))});cb(o)},set:(o,cb)=>{Object.assign(window.__store,JSON.parse(JSON.stringify(o)));cb&&cb()}}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};`;
const SCRIPTS = [STUB, read('i18n.js'), read('exposure-log.js'), read('edu-cards.js'), read('content.js')];
const GAME = '<!doctype html><html><head><meta charset="utf-8"><title>Mega Slots</title></head><body style="margin:0"><canvas id="c" style="width:1200px;height:650px;display:block"></canvas></body></html>';
const ADS = '<!doctype html><html><head><meta charset="utf-8"><title>Film night</title></head><body><h1>Watch tonight</h1><p>Our film club meets on Fridays.</p><img alt="uk88 nạp đầu tặng 100%" src="http://cdn.test/banner/uk88-banner.gif" width="728" height="90"></body></html>';
const PLAIN = '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><p>plain</p></body></html>';

(async () => {
  const browser = await chromium.launch({ headless: true });
  const open = async (html, lang = 'vi') => {
    const c = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const p = await c.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.route('http://*.test/**', (r) => {
      if (r.request().url().includes('cdn.test')) return r.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') });
      return r.fulfill({ contentType: 'text/html', body: html });
    });
    await p.goto('http://site.test/');
    await p.evaluate((l) => { window.__lang = l; }, lang);
    if (lang === 'en') await p.evaluate(() => { window.__seed = { uiLanguage: 'en' }; });
    for (const src of SCRIPTS) await p.addScriptTag({ content: src });
    await p.waitForTimeout(1500);
    return { c, p, errors };
  };
  const panel = (p) => p.evaluate(() => {
    const e = document.getElementById('__risk_ext_explainer');
    if (!e) return null;
    const card = e.querySelector('.__risk_ext_explainer_card');
    const trig = e.querySelector('.__risk_ext_explainer_trigger');
    return { text: e.textContent, card: card ? card.dataset.cardId : null, trigger: trig ? trig.textContent : null, imgs: e.querySelectorAll('img').length };
  });
  const clickWhy = (p, text) => p.evaluate((label) => {
    const b = document.querySelector('#__risk_ext_badge_container .__risk_ext_why');
    if (b && b.textContent.includes(label)) b.click();
    return !!b && b.textContent.includes(label);
  }, text);
  const clickIn = (p, cls) => p.evaluate((c) => { const b = document.querySelector(`#__risk_ext_explainer .${c}`); if (b) b.click(); return !!b; }, cls);

  // Canvas game (social category)
  let { c, p, errors } = await open(GAME);
  chk('C1 canvas badge has the CTA "Trang này có thể đang thao túng bạn thế nào?", panel closed by default', (await clickWhy(p, 'Trang này có thể đang thao túng bạn thế nào?')) && true);
  let s = await panel(p);
  const trigToggle = await p.evaluate(() => document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_trigger_toggle')?.textContent || null);
  chk('C2a trigger collapsed by default: "Xem dấu hiệu…" toggle, no quote yet (R143)',
    !!s && s.trigger === null && (trigToggle || '').includes('Xem dấu hiệu cho thấy đây là game kiểu casino') && (trigToggle || '').endsWith('▾'), trigToggle);
  await clickIn(p, '__risk_ext_explainer_trigger_toggle');
  s = await panel(p);
  chk('C2 panel quotes the canvas trigger (title + canvas), no label explanation repeating the badge (R133)',
    !!s && s.trigger.includes('"Mega Slots"') && s.trigger.includes('khung game lớn') && !s.text.includes('Trang này có vẻ là'), s && s.trigger);
  const cap = await p.evaluate(() => {
    const badge = document.querySelector('#__risk_ext_badge_container > div span').textContent;
    const q = document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_trigger');
    return { badge, maxH: q && getComputedStyle(q).maxHeight !== 'none', scroll: q && getComputedStyle(q).overflowY === 'auto' };
  });
  chk('C2b badge text starts with a capital letter; trigger quote capped with its own scroll bar', /^⚠️ P/.test(cap.badge) && cap.maxH && cap.scroll, JSON.stringify(cap));
  chk('C3 first card for a canvas game is social_casino (its source sits behind "Xem thêm", V1/V2)', s && s.card === 'social_casino', s && s.card);
  const v2 = await p.evaluate(() => {
    const q = (sel) => document.querySelector(`#__risk_ext_explainer ${sel}`);
    return { series: q('.__risk_ext_explainer_series')?.textContent, efficacy: q('.__risk_ext_explainer_efficacy')?.textContent,
      toggle: q('.__risk_ext_explainer_more_toggle')?.textContent, more: !!q('.__risk_ext_explainer_more'), source: (q('.__risk_ext_explainer_card')?.textContent || '').includes('Nguồn:') };
  });
  chk('V1 card v2: series tag "Game casino xã hội #1", efficacy line with arrow, "Xem thêm" closed (no detail, no source yet)',
    v2.series === 'Game casino xã hội #1' && /^→/.test(v2.efficacy || '') && (v2.toggle || '').startsWith('Xem thêm') && !v2.more && !v2.source, JSON.stringify(v2));
  await clickIn(p, '__risk_ext_explainer_more_toggle');
  const v3 = await p.evaluate(() => ({ more: document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_more')?.textContent || '',
    source: document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_card').textContent.includes('Nguồn:'), expanded: (window.__store.eduStats || {}).expanded }));
  const perCard = await p.evaluate(() => (window.__store.eduStats.expandedByCard || {}).social_casino);
  chk('V2 "Xem thêm" shows the detail + source and counts "expanded", also per card', v3.more.includes('409') && v3.source && v3.expanded === 1 && perCard === 1, JSON.stringify(v3));
  await clickIn(p, '__risk_ext_explainer_next');
  s = await panel(p);
  chk('C4 "Xem thẻ khác" moves to the next social card (random_rewards_social)', s && s.card === 'random_rewards_social', s && s.card);
  const moreAfterNext = await p.evaluate(() => !!document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_more'));
  chk('V3 the next card starts with "Xem thêm" closed again', !moreAfterNext);
  await p.waitForTimeout(4000); // canvas poll + rescans re-render the stack
  s = await panel(p);
  chk('C5 panel and card survive re-renders (state owned by runMain)', s && s.card === 'random_rewards_social', s && s.card);
  await clickIn(p, '__risk_ext_explainer_close');
  chk('C6 "Đóng" closes the panel', (await panel(p)) === null);
  await clickWhy(p, 'Trang này có thể đang thao túng bạn thế nào?');
  const reopened = (await panel(p)).card;
  chk('C7 reopening rotates to an UNSEEN card (not social_casino / random_rewards_social again)', reopened === 'near_miss_social', reopened);
  const stats = await p.evaluate(() => window.__store.eduStats);
  chk('C7b local counters: 2 openings, 1 "another tip", shown per card, stored locally', stats && stats.opened === 2 && stats.next === 1 &&
    stats.shown.social_casino === 1 && stats.shown.random_rewards_social === 1 && stats.shown.near_miss_social === 1, JSON.stringify(stats));
  await clickWhy(p, 'Trang này có thể đang thao túng bạn thế nào?');
  chk('C8 the CTA toggles the panel closed', (await panel(p)) === null);
  const fast = await p.evaluate(() => ({ total: window.__store.eduStats.closedFast, byCard: window.__store.eduStats.closedFastByCard }));
  chk('C8b closing within 2 s counts as dismissed-fast, per card too (near_miss_social was shown)', fast.total >= 1 && (fast.byCard || {}).near_miss_social === 1, JSON.stringify(fast));
  await clickWhy(p, 'Trang này có thể đang thao túng bạn thế nào?');
  await p.evaluate(() => history.pushState({}, '', '/other'));
  await p.waitForTimeout(300);
  const afterRoute = await panel(p);
  chk('C9 SPA route change closes the explainer (it described the old route)', afterRoute === null || afterRoute.card === null, JSON.stringify(afterRoute));
  chk('C10 no page errors', errors.length === 0, errors.join(' | '));
  await c.close();

  // Removed ad (ad category). Hostile page CSS like real sites: big body line-height, padded
  // inline buttons with large fonts (R122: the old inline "Why?" link floated a line below the text with a gap).
  const HOSTILE = '<style>body{line-height:3;text-align:center} button{display:inline;padding:20px;margin:15px;line-height:40px;font-size:20px;text-transform:uppercase;min-height:50px}</style>';
  ({ c, p, errors } = await open(ADS.replace('</head>', HOSTILE + '</head>')));
  const lay = await p.evaluate(() => {
    const badge = document.querySelector('#__risk_ext_badge_container > div');
    const span = badge.querySelector('span');
    const why = badge.querySelector('.__risk_ext_why');
    const sr = span.getBoundingClientRect(), wr = why.getBoundingClientRect();
    const br = badge.getBoundingClientRect();
    return { below: wr.top >= sr.bottom - 1, fullWidth: Math.abs(wr.left - br.left) <= 2 && Math.abs(wr.right - br.right) <= 2,
      atBottom: Math.abs(wr.bottom - br.bottom) <= 2, whyH: wr.height, cs: getComputedStyle(why).display };
  });
  chk('Y1 CTA is a footer strip: under the text, edge to edge at the bottom of the badge — despite hostile page CSS',
    lay.below && lay.fullWidth && lay.atBottom && lay.whyH < 60 && lay.cs === 'flex', JSON.stringify(lay));
  await clickWhy(p, 'Quảng cáo này đang dùng chiêu gì?');
  const btns = await p.evaluate(() => [...document.querySelectorAll('#__risk_ext_badge_container button')].map((b) => {
    const cs = getComputedStyle(b);
    return { t: b.textContent, why: b.classList.contains('__risk_ext_why'), h: b.getBoundingClientRect().height, upper: cs.textTransform !== 'none', m: cs.marginTop };
  }));
  // The CTA footer strip is taller (padding + 2-line wrap on narrow badges); plain buttons stay small.
  const badBtns = btns.filter((b) => b.upper || b.h > (b.why ? 60 : 32) || (b.m !== '0px' && !b.why));
  chk('Y2 every badge/panel button ignores hostile page CSS (no uppercase, no 50px min-height, no margins)', btns.length >= 5 && badBtns.length === 0, JSON.stringify(badBtns.length ? badBtns : btns.map((b) => b.t)));
  await clickIn(p, '__risk_ext_explainer_trigger_toggle');
  s = await panel(p);
  chk('A1 ad panel quotes the removed ad\'s alt text', !!s && s.trigger === 'uk88 nạp đầu tặng 100%', s && s.trigger);
  chk('A2 ad panel: ads_economics first, no explanation line repeating the badge (R133)', s && s.card === 'ads_economics' && !s.text.includes('chưa chắc đã là trang cờ bạc'), s && s.card);
  const adCards = [];
  for (let i = 0; i < 4; i++) { await clickIn(p, '__risk_ext_explainer_next'); adCards.push((await panel(p)).card); }
  chk('A3 "Xem thẻ khác" goes through the 4 ad cards and wraps', adCards.join() === 'bonus_wagering,rikvip,house_edge,ads_economics', adCards.join());
  await c.close();

  // Text flag (operator), English UI, hostile segment text; renderBadges called directly
  ({ c, p, errors } = await open(PLAIN, 'en'));
  const r = await p.evaluate(() => {
    const flag = { label: 'gambling_operator', score: 0.9, sequence: '<img src=x onerror="window.__xss=1"> Bet now   on football,\n deposit bonus 200%', source: 'text' };
    const closedState = { openKind: 'content', cardOffset: 1 };
    renderBadges({ gambling_operator: { score: 0.9, neutralScore: 0.05 } }, null, flag, null, 0, 'en', new Set(), () => {}, { ...closedState, onToggle() {}, onNextCard() {}, onClose() {} });
    const closedTrigger = {
      quote: !!document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_trigger'),
      toggle: document.querySelector('#__risk_ext_explainer .__risk_ext_explainer_trigger_toggle')?.textContent || ''
    };
    const state = { openKind: 'content', cardOffset: 1, triggerOpen: true };
    const explainer = { ...state, onToggle() {}, onNextCard() {}, onClose() {} };
    renderBadges({ gambling_operator: { score: 0.9, neutralScore: 0.05 } }, null, flag, null, 0, 'en', new Set(), () => {}, explainer);
    const e = document.getElementById('__risk_ext_explainer');
    const why = [...document.querySelectorAll('#__risk_ext_badge_container .__risk_ext_why')].some((b) => b.textContent.includes('How might this page be manipulating you?'));
    // Borderline badge: no explainer even if openKind says content
    renderBadges({ gambling_operator: { score: 0.4, neutralScore: 0.45 } }, null, null, null, 0, 'en', new Set(), () => {}, explainer);
    const borderlineWhy = !!document.querySelector('#__risk_ext_badge_container .__risk_ext_why');
    return {
      why, borderlineWhy, xss: window.__xss === 1, imgs: e.querySelectorAll('img').length,
      trigger: e.querySelector('.__risk_ext_explainer_trigger').textContent,
      card: e.querySelector('.__risk_ext_explainer_card').dataset.cardId,
      text: e.textContent,
      closedTrigger,
      noPanelNow: !document.getElementById('__risk_ext_explainer')
    };
  });
  await p.waitForTimeout(200);
  const xssLater = await p.evaluate(() => window.__xss === 1);
  chk('T1 flagged text badge has the explainer CTA (English UI)', r.why);
  chk('T1b trigger collapsed unless triggerOpen: "See what triggered the warning" toggle, no quote (R143)',
    !r.closedTrigger.quote && r.closedTrigger.toggle.includes('See what triggered the warning'), JSON.stringify(r.closedTrigger));
  chk('T2 page text is quoted as TEXT (whitespace collapsed), never parsed: no <img>, no script ran',
    r.trigger.startsWith('<img src=x onerror=') && r.trigger.includes('Bet now on football, deposit bonus 200%') && r.imgs === 0 && !r.xss && !xssLater, r.trigger);
  chk('T3 cardOffset 1 -> second operator card (losses_disguised_as_wins); no label explanation', !r.text.includes('real-money gambling site') && r.card === 'losses_disguised_as_wins', r.card);
  chk('T4 borderline badge offers no explainer CTA and no panel', !r.borderlineWhy && r.noPanelNow);
  await c.close();

  await browser.close();
  console.log(failures ? `${failures} FAILED` : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();
