// content.js — main content script. Top frame: extract text, classify it via the
// background/offscreen worker, detect ad and canvas-game signals, render badges.
// iframes: canvas-game detection only (runIframeCanvasGameOnly). See docs/architecture.txt.

// training/collector/extract.js slices this file between the EXTRACTION_CORE markers and
// injects it into Playwright pages, so training data uses the production extraction code.
// Keep the region DOM-only (no chrome.* at parse time) and keep extractAdSignals() and
// extractCanvasGameSignals() inside it.
// === EXTRACTION_CORE_START ===

// Segments shorter than this never reach the classifier (short text scores unreliably).
const MIN_SEGMENT_WORDS = 4;
// Late-booting SPAs render a loading placeholder first, so the debounced rescan reclassifies
// changed text — at most this many times per page/route, to bound live-ticker pages. (P91)
const TEXT_RECLASSIFY_MAX_ATTEMPTS = 5;
// AwareNet's own badge stack (and the explainer panel inside it). Never page content: on a sparse
// page the leaf-text tier read the badge's own words ("✓ No gambling content detected (40%)") into
// a segment, and the badge appearing changed the page text, which triggered a reclassify (R147).
const OWN_UI_SELECTOR = '#__risk_ext_badge_container';
// UI chrome excluded from TEXT extraction. Ad detection uses the narrower selector below.
const EXCLUDED_ANCESTOR_SELECTOR = `nav, header, footer, button, aside, [role="button"], ${OWN_UI_SELECTOR}`;
// Ad detection excludes only <nav> (real ad slots often sit in aside/header/footer/button
// wrappers, P66) and anything under an overlay already hidden by hideOverlayElement()
// (data-risk-ext-hidden), which would otherwise re-qualify on every scan (P76).
const AD_EXCLUDED_ANCESTOR_SELECTOR = `nav, [data-risk-ext-hidden], ${OWN_UI_SELECTOR}`;

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

function isSubstantial(text) {
  return wordCount(text) >= MIN_SEGMENT_WORDS;
}

// Section-sized chunks keep cross-sentence context for the classifier, but a chunk that is too
// large dilutes a small gambling mention. Placeholder value, unvalidated. (P109)
const MAX_CHUNK_WORDS = 300;

function extractSegments() {
  const parts = [];
  const title = document.title && document.title.trim();

  // A heading is grouped with all following paragraphs (until the next heading) up to
  // MAX_CHUNK_WORDS — headings alone score unreliably. A heading with no paragraph is classified
  // alone if long enough.
  const contentEls = Array.from(document.querySelectorAll('h1, h2, h3, p')).filter(
    (el) => !el.closest(EXCLUDED_ANCESTOR_SELECTOR)
  );
  const consumed = new Set();
  // document.title is folded into the first unit in document order (title + heading + section),
  // never classified alone. (P12)
  let titleUsed = !title;
  contentEls.forEach((el, i) => {
    if (consumed.has(i)) return;
    const text = el.innerText.trim();
    if (!text) return;

    let combined = text;
    if (el.tagName !== 'P') {
      let j = i + 1;
      while (j < contentEls.length && contentEls[j].tagName === 'P' && wordCount(combined) < MAX_CHUNK_WORDS) {
        const nextText = contentEls[j].innerText.trim();
        if (nextText) combined = `${combined} ${nextText}`;
        consumed.add(j);
        j++;
      }
    }
    if (!titleUsed) {
      combined = `${title} ${combined}`;
      titleUsed = true;
    }
    if (isSubstantial(combined)) parts.push(combined);
  });

  // Title existed but there were no headings/paragraphs to fold it into.
  if (!titleUsed && isSubstantial(title)) parts.push(title);

  // Image alt/title text: gambling banners are often pure images. Runs unconditionally. Most alt
  // text is too short for this gate — hence the pattern-match path in extractAdSignals().
  Array.from(document.querySelectorAll('img'))
    .filter((el) => !el.closest(EXCLUDED_ANCESTOR_SELECTOR))
    .forEach((img) => {
      const altText = (img.getAttribute('alt') || '').trim();
      const titleText = (img.getAttribute('title') || '').trim();
      const combined = [altText, titleText].filter(Boolean).join(' ');
      if (isSubstantial(combined)) parts.push(combined);
    });

  // Fallback tiers for sparse pages, most to least structured:
  if (parts.length <= 1 && document.body) {
    // Leaf-text tier: SPA UIs (e.g. Facebook Instant Games lobbies) put text in bare div/span.
    // Sparse pages only — without tag semantics it is noisy. (P19)
    extractLeafTextSegments().forEach((t) => parts.push(t));
  }
  // Runs only if the leaf tier found nothing (it returns merged chunks, so `<= 1` here would
  // add near-duplicates). (P109)
  if (parts.length === 0 && document.body) {
    // Last resort: split body text into sentence-sized chunks.
    let bodyText = document.body.innerText || '';
    const ownUi = document.querySelector(OWN_UI_SELECTOR);
    if (ownUi && ownUi.innerText) bodyText = bodyText.replace(ownUi.innerText, ' '); // R147
    bodyText.split(/(?<=[.!?])\s+/).forEach((s) => {
      const t = s.trim();
      if (t.length > 15 && isSubstantial(t) && !looksLikeCodeOrData(t)) parts.push(t);
    });
  }
  return parts.slice(0, 20); // cap for MVP — keep per-page latency reasonable
}

// Inline formatting tags still count as leaf text.
const INLINE_FORMATTING_TAGS = new Set([
  'B', 'I', 'EM', 'STRONG', 'SPAN', 'A', 'SMALL', 'MARK', 'U', 'BR', 'CODE'
]);
// Tags that never carry prose. Excluded outright: a page's CSS can un-hide SCRIPT/STYLE (a
// Next.js hydration payload once leaked in as a segment — root cause Q).
const NON_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME']);
// Cap on elements examined by the leaf scan (it fires on the heaviest SPA pages).
const LEAF_SCAN_ELEMENT_CAP = 4000;

function isLeafTextElement(el) {
  if (NON_TEXT_TAGS.has(el.tagName)) return false;
  for (const child of el.children) {
    if (NON_TEXT_TAGS.has(child.tagName)) return false;
    if (!INLINE_FORMATTING_TAGS.has(child.tagName)) return false;
  }
  return true;
}

// Code/JSON payloads are dense in structural punctuation; second guard against the root
// cause Q leak.
function looksLikeCodeOrData(text) {
  const structuralChars = (text.match(/[{}[\]\\";]/g) || []).length;
  return structuralChars / text.length > 0.05;
}

function extractLeafTextSegments() {
  const seen = new Set();
  const parts = [];
  const all = document.body.querySelectorAll('*');
  // Merge consecutive leaves into one chunk (up to MAX_CHUNK_WORDS): adjacent short UI labels
  // only make sense together. Coarse on purpose ("next qualifying leaf in scan order"). (P109)
  let buffer = '';
  const flush = () => {
    const t = buffer.trim();
    if (t && isSubstantial(t) && !looksLikeCodeOrData(t)) parts.push(t);
    buffer = '';
  };
  for (let i = 0; i < all.length && i < LEAF_SCAN_ELEMENT_CAP; i++) {
    if (parts.length >= 20) break;
    const el = all[i];
    if (el.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue;
    if (!isLeafTextElement(el)) continue;
    const text = el.innerText && el.innerText.trim();
    if (!text || seen.has(text) || looksLikeCodeOrData(text)) continue;
    seen.add(text);
    if (buffer && wordCount(`${buffer} ${text}`) > MAX_CHUNK_WORDS) flush();
    buffer = buffer ? `${buffer} ${text}` : text;
  }
  flush();
  return parts;
}

// The fine-tuned classifier's own label strings (train.py LABELS / config.json id2label) — not
// NLI hypothesis text anymore (Initiative 1 swap, root cause TT/VV/D; see
// docs/new_feature_plan.txt). Reused directly rather than mapped, so there's one source of truth
// for what these three strings mean instead of a second table that can drift from the model.
const NEUTRAL_LABEL = 'non_gambling';
// Also the label of pattern-matched ad signals — an ad promoting a gambling operator IS
// gambling_operator content, so both signal types share one label now (was a distinct "ad" label
// before the swap; see root cause UU on why "ad" as its own class was unreliable).
const GAMBLING_OPERATOR_LABEL = 'gambling_operator';
// Label of canvas-game signals — deliberately not the operator label: a canvas game is the
// gambling content itself, and the ad badge wording ("this page itself may not be a gambling
// site") would be wrong.
const SOCIAL_CASINO_LABEL = 'social_casino';
// Thresholds for the fine-tuned model's 3-way softmax scores (sum to 1 across the three labels).
// History: 0.75/0.85 for the zero-shot model; 0.45/0.75/0.15 hand-tuned after the run13 swap and
// kept after a labeled sweep on run17 (P147). R113 (user decision): HIGH 0.75 -> 0.55 for run24 —
// the best test-set sweep point (solo F1 0.881 -> 0.893: +4 caught, +2 false flags), seed near its
// best, the real-site regression set unchanged. Measured at SEGMENT level only; page-level behavior
// is unmeasured. GAMBLING_KEYWORDS remains as a safety net.
const FLAG_THRESHOLD = 0.45;
// A single segment at or above this can flag the page alone; below it needs corroboration. With
// NEUTRAL_MARGIN 0.15 the confidence path (a) effectively starts at 0.575 (score - neutral >= 0.15
// with neutral = 1 - score); a keyword-path segment (b) flags alone from 0.55.
const HIGH_CONFIDENCE_THRESHOLD = 0.55;
// A gambling label must beat the segment's own neutral score by this margin to qualify on
// confidence alone (path a of segmentQualifies). A keyword match bypasses it (path b, P8):
// "Lucky Coins - Free Social Casino Game" scored social .881 vs neutral .787.
const NEUTRAL_MARGIN = 0.15;
// Lexical co-signal: corroborates scores between FLAG_THRESHOLD and HIGH_CONFIDENCE_THRESHOLD
// and bypasses NEUTRAL_MARGIN. Excludes words with everyday non-gambling uses ("odds", "vip
// rewards", P14a) because promotional copy already scores high on tone alone (root cause D).
// "gambling"/"gamble" were added after a real lobby page was missed (P41).
const GAMBLING_KEYWORDS =
  /\b(bet|betting|casino|slots?|jackpot|wager|free spins?|deposit bonus|poker|roulette|blackjack|sportsbook|no deposit|gambling|gamble)\b/i;

// ---------- exposure log (P96) & per-origin dismiss (P97) ----------

// Per-origin, per-day counts of flagged pages, removed ads and flagged visible time; read by
// popup.js. Storage key, retention, local-date key and the update rule live in exposure-log.js
// (loaded before this file). No risk score is stored.
//
// Written by the BACKGROUND since P153: a content script's own read-modify-write is two async
// storage hops, and on tab close / reload the page is torn down before they finish, so the
// pagehide flush was lost (live test, R115). sendMessage is posted synchronously, the worker
// outlives the page and does the hops, and its single write chain also serializes concurrent
// TABS (previously a rare undercount). Messages are sent immediately, not queued behind earlier
// writes, so the pagehide one is not stuck behind a pending callback.
// Fallback: if the background does not answer (extension context invalidated, stubbed tests),
// write locally, serialized per tab as before (P142). An answer lost because the page unloaded
// gets no fallback; the background has already written, so nothing is double-counted.
// `kind` is 'flagged', 'adsRemoved' or 'flaggedVisibleMs'; `onWritten(originLog)` runs after the
// write lands (only when this page is still alive to hear about it).
// `dedupe` (only for 'flagged'): the background counts it at most once per tab + host per 30 min
// (P152; see background.js recordExposure) and still answers with the origin log when it does
// not count, so onWritten runs either way. The local fallback has no dedupe (counts every load).
let localExposureWriteChain = Promise.resolve();
function recordExposureLocally(hostname, kind, count, onWritten) {
  localExposureWriteChain = localExposureWriteChain.then(
    () =>
      new Promise((resolve) => {
        try {
          chrome.storage.local.get(EXPOSURE_LOG_STORAGE_KEY, (result) => {
            const log = (result && result[EXPOSURE_LOG_STORAGE_KEY]) || {};
            const originLog = applyExposure(log, hostname, kind, count, Date.now());
            chrome.storage.local.set({ [EXPOSURE_LOG_STORAGE_KEY]: { ...log, [hostname]: originLog } }, () => {
              resolve();
              if (onWritten) onWritten(originLog);
            });
          });
        } catch (e) {
          resolve(); // e.g. extension context invalidated by a reload — never stall the chain
        }
      })
  );
}

function recordExposure(kind, count, onWritten, dedupe = false) {
  if (!count) return;
  const hostname = location.hostname;
  if (!hostname) return;
  try {
    chrome.runtime.sendMessage(
      { target: 'background', type: 'RECORD_EXPOSURE', payload: { hostname, kind, count, dedupe } },
      (response) => {
        void chrome.runtime.lastError; // read it so Chrome does not log "Unchecked runtime.lastError"
        if (response && response.ok) {
          if (onWritten) onWritten(response.originLog);
        } else if (!response) {
          recordExposureLocally(hostname, kind, count, onWritten); // background did not handle it
        }
        // response.ok === false: the background's storage write failed; a local retry would hit
        // the same storage, so drop it (best effort, like every exposure count).
      }
    );
  } catch (e) {
    recordExposureLocally(hostname, kind, count, onWritten);
  }
}

// Per-origin dismiss, reachable from the badge. main() checks it before runMain() and skips
// ALL scanning, not just text — the motivating false positive was ad removal (root cause Y).
// No confirmation, no expiry; undo is in the popup's Dismissed list. Ads already removed
// stay removed.
const WHITELIST_STORAGE_KEY = 'whitelistedOrigins'; // must match popup.js's constant of the same name

function dismissCurrentOrigin() {
  const hostname = location.hostname;
  if (!hostname) return;
  chrome.storage.local.get(WHITELIST_STORAGE_KEY, (result) => {
    const list = { ...((result && result[WHITELIST_STORAGE_KEY]) || {}) };
    list[hostname] = Date.now();
    chrome.storage.local.set({ [WHITELIST_STORAGE_KEY]: list }, () => {
      console.log(`[risk-ext] P97: "${hostname}" dismissed — this extension will do nothing here starting next page load`);
      const container = document.getElementById('__risk_ext_badge_container');
      if (container) container.remove();
    });
  });
}


// Ad banners are often pure images/iframes with 1-3-word alt text ("net88 popup ads"), too
// short for the classifier. extractAdSignals() is a separate non-NLI path: brand + suffix
// (68/88/99-style digits, vip/win/bet) matched over alt+title+src+id+class. Loose on purpose
// (P45); the corroboration requirements below tighten it back. background.js used this same regex
// for redirect hijacks until P150 (now gambling-host.js, hostname only); it was kept here because an
// ad match still needs a second signal (AD_PATH_PATTERN etc.), so its false positives cost less.
const AD_BRAND_PATTERN = /\b[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})\b/i;
// Hostname variant without the trailing \b: a real ad's brand was glued to more letters in its
// <a> href ("uk88chinhhang.com"), which \b silently fails (likely deliberate evasion). Used
// for a wrapping anchor's hostname only; in flowing text it would false-positive ("reviews"
// -> review+bet). (P68)
const AD_BRAND_PATTERN_HOSTNAME_PREFIX = /\b[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})/i;
// Brand test for URLs (src, wrapping link), segment by segment (R147, corrected R148). Run over a
// whole URL, the loose pattern above matched fragments of machine-generated text: base64 data: URIs
// and random path IDs (blogger/googleusercontent "AVvXsEgN0lL…"), which then qualified with any
// second signal (a doubleclick link, "Banner" in a file name). Now:
//  - data: URIs carry no brand at all;
//  - a URL segment (between / ? & = ; #) with 2+ lowercase->uppercase switches is an opaque
//    machine ID and is skipped whole (readable names have at most one: "VSbet-khuyen-mai", "SunWin");
//  - in the remaining segments a brand must be a whole token of <= 13 characters.
// No per-token case rule: R147 rejected any token with a lowercase->uppercase switch, which missed
// camel-case brands (SunWin, HitClub, BayVip) and barely helped on random IDs (simulated false
// brand rate on 60-char base64url IDs: 0.77% old whole-URL regex, 0.69% R147, 0.000% R148; on
// 12-char IDs R148 still matches ~0.7%, and a brand alone never qualifies).
const AD_BRAND_TOKEN_PATTERN = /^[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})$/i;
const AD_URL_OPAQUE_SEGMENT_MIN_SWITCHES = 2;
function isOpaqueUrlSegment(segment) {
  return (segment.match(/[a-z][A-Z]/g) || []).length >= AD_URL_OPAQUE_SEGMENT_MIN_SWITCHES;
}
function urlHasBrandToken(url) {
  if (!url || /^\s*data:/i.test(url)) return false;
  return url
    .split(/[\/?&=;#]/)
    .filter((segment) => !isOpaqueUrlSegment(segment))
    .some((segment) => segment.split(/[^A-Za-z0-9]+/).some((token) => token.length <= 13 && AD_BRAND_TOKEN_PATTERN.test(token)));
}
// A creative this small or hidden is a tracking pixel or an icon, never a gambling banner (R147:
// a display:none 1x1 doubleclick Floodlight iframe and 18x18 "opens in a new window" icons were
// removed as gambling ads). Uses attributes, inline style and an image's decoded size only, never
// layout, so a lazy-loading ad with no size yet is still evaluated.
const AD_MIN_CREATIVE_SIZE_PX = 32;
function isTrackingPixelOrIcon(el) {
  const style = el.getAttribute('style') || '';
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
  const w = parseInt(el.getAttribute('width'), 10);
  const h = parseInt(el.getAttribute('height'), 10);
  if (w && h && w <= AD_MIN_CREATIVE_SIZE_PX && h <= AD_MIN_CREATIVE_SIZE_PX) return true;
  if (el.tagName === 'IMG' && el.complete && el.naturalWidth > 0 &&
      el.naturalWidth <= AD_MIN_CREATIVE_SIZE_PX && el.naturalHeight <= AD_MIN_CREATIVE_SIZE_PX) return true;
  return false;
}
// Ad-creative path naming. Must accompany the brand pattern, which alone matches "web3",
// "iphone15", "office365".
const AD_PATH_PATTERN = /(\/ads\/|banner|popup|-cta-\d*\.|promo)/i;
// Image-proxy CDNs seen hosting gambling creatives (lh1-lh6.googleusercontent.com, no file
// extension). Short, evidence-based list; corroboration only, never alone. (P46, P51)
const SUSPICIOUS_IMAGE_CDN_HOST_PATTERN = /^lh\d+\.googleusercontent\.com$/i;
function hasSuspiciousImageCdnHost(src) {
  try {
    return SUSPICIOUS_IMAGE_CDN_HOST_PATTERN.test(new URL(src, location.href).hostname);
  } catch {
    return false;
  }
}
// Generic ad-network vocabulary. Corroboration/visibility only — never flags alone, since most
// ads are not gambling. (P29)
const GENERIC_AD_MARKERS =
  /(adsbygoogle|doubleclick\.net|googlesyndication\.com|taboola\.com|outbrain\.com|adnxs\.com|criteo\.com|\bad-?container\b|\bad-?slot\b|\bsponsored\b)/i;
// Cap on <div>/<ins> elements tested for ad-slot markers.
const AD_SLOT_SCAN_ELEMENT_CAP = 3000;
// Same cap for the bare-anchor scan (P74).
const BARE_ANCHOR_SCAN_ELEMENT_CAP = 3000;
// Fixed confidence of a pattern-matched ad (no NLI); above HIGH_CONFIDENCE_THRESHOLD so one
// signal qualifies.
const AD_MATCH_CONFIDENCE = 0.9;

// Weak corroborator (P17): IAB banner shapes (wide, or ~square 150-500px). Alone too weak; it
// substitutes for one of brand/path, never both. Works for iframes. The .gif/.webp check is a
// bonus, not required (CDN-proxied ads have no extension, P47).
function looksLikeAdBannerCreative(el) {
  // parseInt, not Number: width="300px" must parse. (P50)
  const w = parseInt(el.getAttribute('width'), 10);
  const h = parseInt(el.getAttribute('height'), 10);
  if (!w || !h) return false;
  const ratio = w / h;
  const isWideBanner = ratio >= 3; // e.g. 728x90, 468x60, 320x50
  const isSquarePromo = ratio >= 0.8 && ratio <= 1.25 && w >= 150 && w <= 500; // e.g. 300x250, 400x400
  return isWideBanner || isSquarePromo;
}

// Many ad networks render the creative inside a cross-origin iframe whose contents we cannot
// see, but the iframe src and its wrapper (div/ins.adsbygoogle) are visible. extractAdSignals()
// scans img/iframe directly plus div/ins that look like ad slots by class/id. (P28)
function findAdSlotContainers() {
  const all = document.querySelectorAll('div, ins');
  const containers = [];
  for (let i = 0; i < all.length && i < AD_SLOT_SCAN_ELEMENT_CAP; i++) {
    const el = all[i];
    const idAndClass = `${el.id || ''} ${el.getAttribute('class') || ''}`;
    if (GENERIC_AD_MARKERS.test(idAndClass) && !el.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)) {
      containers.push(el);
    }
  }
  return containers;
}

// Cluster inference (P48): one qualifying ad implies the other candidates in its container are
// ads too ("normal sites won't have a single gambling ad"). The container is the nearest ancestor
// holding another candidate, searched at most this deep — deeper landed on whole content grids and
// deleted unrelated movie posters (P53, root cause Y).
const CONTAINER_SEARCH_MAX_DEPTH = 3;
// Also skip containers holding more candidates than a real ad block plausibly would. (P52)
const CONTAINER_MAX_CANDIDATES = 15;

function findContainer(el, allCandidates) {
  let node = el.parentElement;
  let depth = 0;
  while (node && depth < CONTAINER_SEARCH_MAX_DEPTH) {
    if (allCandidates.some((other) => other !== el && node.contains(other))) {
      const containedCount = allCandidates.reduce((n, c) => n + (node.contains(c) ? 1 : 0), 0);
      if (containedCount > CONTAINER_MAX_CANDIDATES) return null;
      return node;
    }
    node = node.parentElement;
    depth++;
  }
  return null; // no sibling candidate found within range — not part of a shared block
}

// Full-viewport popup overlays (P69, root cause HH): removing only the creative leaves an empty
// dimmed overlay still blocking the page. Narrow test — fixed position + both dimensions full
// viewport, INLINE style only. Accepted residual risk: a false-positive ad inside a legitimate
// full-viewport overlay (cookie banner, age gate, lightbox) takes the whole overlay with it.
const OVERLAY_SEARCH_MAX_DEPTH = 6;
function looksLikeFullViewportOverlay(el) {
  const style = el.style;
  if (!style || style.position !== 'fixed') return false;
  const fullWidth = style.width === '100vw' || style.width === '100%';
  const fullHeight = style.height === '100vh' || style.height === '100%';
  return fullWidth && fullHeight;
}
function findEnclosingOverlay(el) {
  let node = el.parentElement;
  let depth = 0;
  while (node && depth < OVERLAY_SEARCH_MAX_DEPTH) {
    if (looksLikeFullViewportOverlay(node)) return node;
    node = node.parentElement;
    depth++;
  }
  return null;
}

// Loose overlay check, used only for anchors that already qualify on their own signals (P74,
// P75): accepts computed style (Tailwind `fixed inset-0` has no inline style). Checks computed
// insets first — getBoundingClientRect() is the painted size and under-reports mid enter-transition
// (P75) — then explicit 100vw/100%, then the rect.
function looksLikeFullViewportOverlayComputed(el) {
  const style = getComputedStyle(el);
  if (style.position !== 'fixed') return false;
  const insetsAllZero =
    parseFloat(style.top) === 0 &&
    parseFloat(style.right) === 0 &&
    parseFloat(style.bottom) === 0 &&
    parseFloat(style.left) === 0;
  if (insetsAllZero) return true;
  const fullWidth = style.width === '100vw' || style.width === '100%';
  const fullHeight = style.height === '100vh' || style.height === '100%';
  if (fullWidth && fullHeight) return true;
  const rect = el.getBoundingClientRect();
  return rect.width >= window.innerWidth - 2 && rect.height >= window.innerHeight - 2;
}
function findEnclosingOverlayLoose(el) {
  let node = el.parentElement;
  let depth = 0;
  while (node && depth < OVERLAY_SEARCH_MAX_DEPTH) {
    if (looksLikeFullViewportOverlay(node) || looksLikeFullViewportOverlayComputed(node)) return node;
    node = node.parentElement;
    depth++;
  }
  return null;
}

// Bare click-trap anchors (P74, root cause LL): an empty <a target=_blank rel=sponsored> filling a
// full-viewport overlay has no img/iframe, so the candidate scan never saw it. Requires a
// structurally bare anchor plus two independent signals: a brand token in the linked hostname (no
// trailing \b) and either an ad path or rel=sponsored.
function findBareOverlayAdAnchors() {
  const anchors = document.querySelectorAll('a[href]');
  const found = [];
  for (let i = 0; i < anchors.length && i < BARE_ANCHOR_SCAN_ELEMENT_CAP; i++) {
    const a = anchors[i];
    if (a.children.length > 0 || a.textContent.trim()) continue; // not a bare click-trap
    if (a.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)) continue;
    const href = a.getAttribute('href') || '';
    let hostname = '';
    try {
      hostname = new URL(href, location.href).hostname;
    } catch {
      continue;
    }
    const rel = (a.getAttribute('rel') || '').toLowerCase();
    const brandMatch = AD_BRAND_PATTERN_HOSTNAME_PREFIX.test(hostname);
    const pathMatch = AD_PATH_PATTERN.test(href);
    const sponsoredMatch = rel.includes('sponsored');
    if (!brandMatch || !(pathMatch || sponsoredMatch)) continue;

    const overlay = findEnclosingOverlayLoose(a);
    found.push({
      element: overlay || a,
      signal: {
        label: GAMBLING_OPERATOR_LABEL,
        sequence: `<a> href="${href.slice(0, 80)}" rel="${rel}" (bare click-trap anchor${
          overlay ? ', full-viewport overlay' : ''
        })`
      }
    });
  }
  return found;
}

// Describes a removed element by the attributes that identify its tag (anchors have no alt/src). (P75)
function describeRemovedElement(el) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') {
    return `<a> href="${(el.getAttribute('href') || '').slice(0, 80)}" rel="${(el.getAttribute('rel') || '').trim()}"`;
  }
  return `<${tag}> alt="${(el.getAttribute('alt') || '').trim()}" src="${(el.getAttribute('src') || '').slice(0, 80)}"`;
}

// Overlays are HIDDEN, not deleted (P76/P79, root cause MM). Deleting a subtree a framework
// (React/Next.js) still references corrupts its virtual-DOM bookkeeping and crashed a real site;
// hiding looks the same to the user. The hide uses an injected stylesheet rule with !important
// plus inline styles: a site's popup-timer script later reset inline `display`, and a stylesheet
// !important beats a non-important inline write regardless of order. Leaf ad elements are still
// deleted outright.
const HIDE_STYLE_ELEMENT_ID = '__risk_ext_hide_style';
function ensureHideStyleInjected() {
  if (document.getElementById(HIDE_STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = HIDE_STYLE_ELEMENT_ID;
  style.textContent =
    '[data-risk-ext-hidden]{display:none !important;visibility:hidden !important;pointer-events:none !important;}';
  (document.head || document.documentElement).appendChild(style);
}

function hideOverlayElement(el) {
  ensureHideStyleInjected();
  el.style.setProperty('display', 'none', 'important');
  el.style.setProperty('pointer-events', 'none', 'important');
  // Marks the subtree as handled: keeps it out of later scans (AD_EXCLUDED_ANCESTOR_SELECTOR) and
  // activates the stylesheet rule above.
  el.setAttribute('data-risk-ext-hidden', '1');
}

// Ad removal (P49) is the ONLY DOM-mutating behavior in the extension; everything else only
// reports. Scoped to elements extractAdSignals() itself identified (direct matches and
// cluster-inferred siblings) — text-classifier flags never touch the page.
function removeAdElements(elements) {
  const removed = [];
  for (const el of elements) {
    if (!el.isConnected) continue;
    // Act on the enclosing overlay INSTEAD of the element (hiding it hides its descendants; hiding
    // twice is harmless). Check el itself first (P77): findBareOverlayAdAnchors() can already resolve
    // its target to the overlay, and the ancestor-only walk then fell through to el.remove() on the
    // overlay — the crash the hide was meant to prevent. Inline + computed checks are both safe here
    // (this is the exact element being acted on).
    const selfIsOverlay = looksLikeFullViewportOverlay(el) || looksLikeFullViewportOverlayComputed(el);
    const overlay = selfIsOverlay ? el : findEnclosingOverlay(el);
    if (overlay) {
      removed.push(
        `<${overlay.tagName.toLowerCase()}> (full-viewport overlay wrapping a removed ad, HIDDEN not deleted — P76) id="${(overlay.id || '').trim()}"`
      );
      hideOverlayElement(overlay);
      continue;
    }
    removed.push(describeRemovedElement(el));
    el.remove();
  }
  // Destructive action: always log exactly what was removed.
  if (removed.length > 0) {
    console.log(`[risk-ext] removed/hidden ${removed.length} gambling ad element(s):`, removed);
    recordExposure('adsRemoved', removed.length); // P96
  }
}

// Shared with watchForLateAds()'s synchronous fast path so both apply the same qualification
// logic. (P57)
function evaluateAdCandidate(el) {
  if ((el.tagName === 'IMG' || el.tagName === 'IFRAME') && isTrackingPixelOrIcon(el)) {
    return { qualifies: false, genericMatch: false, signal: null }; // R147
  }
  const alt = (el.getAttribute('alt') || '').trim();
  const title = (el.getAttribute('title') || '').trim();
  const src = el.getAttribute('src') || '';
  const idAndClass = `${el.id || ''} ${el.getAttribute('class') || ''}`;
  // Fold the nearest ancestor <a>'s href/id/class into the haystack: a real ad's brand and ad path
  // lived on the wrapping link, not the image. (P68)
  const wrappingAnchor = el.closest('a');
  const anchorHref = wrappingAnchor ? wrappingAnchor.getAttribute('href') || '' : '';
  const anchorIdAndClass = wrappingAnchor
    ? `${wrappingAnchor.id || ''} ${wrappingAnchor.getAttribute('class') || ''}`
    : '';
  // data: URIs are dropped from the haystack: base64 is not words (R147).
  const srcForText = /^\s*data:/i.test(src) ? '' : src;
  const haystack = `${alt} ${title} ${srcForText} ${idAndClass} ${anchorHref} ${anchorIdAndClass}`;
  // Brand: the loose \b pattern over human-written text (alt, title, id/class), token-wise over URLs.
  const textForBrand = `${alt} ${title} ${idAndClass} ${anchorIdAndClass}`;

  // The haystack test needs a trailing \b; a brand glued to more hostname text
  // ("uk88chinhhang.com") needs the relaxed hostname check. (P68)
  let anchorHostnameBrandMatch = false;
  if (wrappingAnchor && anchorHref) {
    try {
      anchorHostnameBrandMatch = AD_BRAND_PATTERN_HOSTNAME_PREFIX.test(new URL(anchorHref, location.href).hostname);
    } catch {
      anchorHostnameBrandMatch = false;
    }
  }

  const brandMatch =
    AD_BRAND_PATTERN.test(textForBrand) || urlHasBrandToken(src) || urlHasBrandToken(anchorHref) || anchorHostnameBrandMatch;
  const pathMatch = AD_PATH_PATTERN.test(haystack);
  const genericMatch = GENERIC_AD_MARKERS.test(haystack);
  const dimensionMatch = brandMatch || pathMatch ? looksLikeAdBannerCreative(el) : false;
  const cdnMatch = brandMatch && src ? hasSuspiciousImageCdnHost(src) : false;

  // Generic-ad and suspicious-CDN signals corroborate only, never flag alone. (P29, P46)
  const qualifies =
    (brandMatch && pathMatch) ||
    (dimensionMatch && (brandMatch || pathMatch)) ||
    (genericMatch && (brandMatch || pathMatch)) ||
    (cdnMatch && brandMatch);

  return {
    qualifies,
    genericMatch,
    signal: qualifies
      ? {
          label: GAMBLING_OPERATOR_LABEL,
          sequence: `<${el.tagName.toLowerCase()}> alt="${alt}" title="${title}" src="${src.slice(0, 80)}"`,
          element: el
        }
      : null
  };
}

function extractAdSignals() {
  const imgsAndIframes = Array.from(document.querySelectorAll('img, iframe')).filter(
    (el) => !el.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)
  );
  const candidates = [...imgsAndIframes, ...findAdSlotContainers()];

  const directMatches = [];
  const signals = [];
  let genericAdSlotCount = 0;
  for (const el of candidates) {
    const { qualifies, genericMatch, signal } = evaluateAdCandidate(el);
    if (genericMatch) genericAdSlotCount++;
    if (!qualifies) continue;
    // No cap on direct matches: an earlier `break` after 10 silently skipped later real ads on
    // ad-heavy pages (P56, root cause AA).
    directMatches.push(el);
    signals.push(signal);
  }

  // Cluster inference (P48): expand to the whole container; uncapped so every member is
  // accounted for and removed.
  const qualifyingElements = new Set(directMatches);
  const inferredCount = { value: 0 };
  for (const el of directMatches) {
    const container = findContainer(el, candidates);
    if (!container) continue;
    for (const candidate of candidates) {
      if (qualifyingElements.has(candidate)) continue;
      if (!container.contains(candidate)) continue;
      qualifyingElements.add(candidate);
      inferredCount.value++;
      signals.push({
        label: GAMBLING_OPERATOR_LABEL,
        sequence: `<${candidate.tagName.toLowerCase()}> inferred sibling of a qualifying ad in the same container`,
        element: candidate
      });
    }
  }

  // Bare click-trap anchors (P74): merged here so every caller picks them up.
  for (const target of findBareOverlayAdAnchors()) {
    if (qualifyingElements.has(target.element)) continue;
    qualifyingElements.add(target.element);
    signals.push(target.signal);
  }

  // Always log a non-empty scan so "nothing found" and "ad slots found, none gambling" are
  // distinguishable. (P27)
  if (signals.length > 0 || genericAdSlotCount > 0) {
    console.log(
      `[risk-ext] ad scan: ${candidates.length} candidate element(s), ${genericAdSlotCount} looked like a generic ad slot, ` +
        `${directMatches.length} direct match(es), ${inferredCount.value} inferred via shared container (P48)`,
      signals
    );
  }

  return { signals, elements: Array.from(qualifyingElements) };
}

// Canvas-game detection. A canvas's contents are opaque, but the peripheral UI (top-up buttons,
// table ids, onclick handlers) sits in ordinary DOM attributes.
// Path 1, attribute path: scans id/class/onclick VALUES — never text. It does not require a
// canvas (a game lobby has none until a game starts, P114). Instead the vocabulary is split: one
// STRONG term qualifies; WEAK terms (contest, tournament, table_N, password_protected — common
// CMS/site names) need 2+ distinct ones. A reasoned mitigation, not validated; the vocabulary was
// seeded from one real page's markup.
const SOCIAL_CASINO_ATTR_KEYWORDS_STRONG = /(chip[_-]?balance|slot[_-]?player|quay\s?hũ|nổ\s?hũ|sòng\s?bài)/i;
const SOCIAL_CASINO_ATTR_KEYWORDS_WEAK =
  /(recharge|nạp\s?ngay|buy[_-]?in|contest|tournament|jackpot|table_\d+|password_protected)/i;
const SOCIAL_CASINO_WEAK_MATCH_MIN = 2;
// Bounds the per-element attribute scan.
const CANVAS_GAME_SCAN_ELEMENT_CAP = 3000;

// Path 2, identity + canvas (P117; replaces P116's text-based path, which was reverted: real
// canvas-game pages carry no such text). Requires BOTH:
//   (a) page identity: hostname, <title>, og:title, og:site_name — one strong term; meta
//       description/og:description/keywords — SOCIAL_CASINO_IDENTITY_META_MIN distinct terms.
//   (b) a game canvas: at least BIG_GAME_CANVAS_MIN_SIZE_PX in both dimensions AND either a
//       game-named own id/class or ancestor (within CANVAS_ANCESTOR_NAME_DEPTH — a bare Emscripten
//       `<canvas id="canvas">` sits in #gameContainer), or >= CANVAS_VIEWPORT_AREA_RATIO of the
//       viewport.
// Iframes borrow the top tab's hostname/title (P119). Canvases are responsive, so size is
// re-measured on every scan (see the poll) and the absolute floor stays tiny.
const CANVAS_GAME_NAME_PATTERN = /game|webgl|unity|cocos|phaser|pixi|c2canvas|emscripten/i;
const BIG_GAME_CANVAS_MIN_SIZE_PX = 150;
const CANVAS_ANCESTOR_NAME_DEPTH = 4;
const CANVAS_VIEWPORT_AREA_RATIO = 0.25;
// The viewport-dominant leg also needs a game-like aspect ratio: a casino-titled news page with a
// full-width 1200x400 chart qualified without it. Games are 16:9, 4:3, 1:1 or portrait; charts
// are ~3:1. An 800x600 chart still passes (accepted risk).
const CANVAS_GAME_ASPECT_MIN = 0.5;
const CANVAS_GAME_ASPECT_MAX = 2;
const SOCIAL_CASINO_IDENTITY_META_MIN = 2;
// Unicode lookarounds instead of \b (ASCII-only in JS, wrong around Vietnamese diacritics).
// Vietnamese terms are listed explicitly (no translation on this path). Global flag: also
// counts distinct terms in meta text.
const SOCIAL_CASINO_IDENTITY_TEXT =
  /(?<![\p{L}\p{N}])(casinos?|slots?|poker|jackpot|roulette|blackjack|nổ\s?hũ|sòng\s?bài|bắn\s?cá|game\s?bài|tài\s?xỉu)(?![\p{L}\p{N}])/giu;
// Hostnames glue words together, so this is a substring match — hence no "bet"/"win"
// (better/window) and slot(?!h) for "sloth".
const SOCIAL_CASINO_IDENTITY_HOST = /(casino|slots|slot(?!h)|poker|jackpot|roulette|blackjack|nohu|taixiu|gamebai)/i;

// NFC-normalize: Vietnamese is stored composed or decomposed, and the regexes are NFC.
function nfc(text) {
  return (text || '').normalize('NFC');
}

function metaContent(selector) {
  const el = document.querySelector(selector);
  return nfc(el ? el.getAttribute('content') || '' : '');
}

function normalizeIdentityTerm(term) {
  return term.toLowerCase().replace(/s$/, ''); // casino/casinos, slot/slots count as ONE term
}

function findCasinoPageIdentity() {
  const strong = []; // { source, term, text }
  const addStrong = (source, text) => {
    if (!text) return;
    const m = text.match(SOCIAL_CASINO_IDENTITY_TEXT);
    if (m) strong.push({ source, term: normalizeIdentityTerm(m[0]), text: text.trim().slice(0, 60) });
  };
  const host = location.hostname || '';
  const hostMatch = host.match(SOCIAL_CASINO_IDENTITY_HOST);
  if (hostMatch) strong.push({ source: 'hostname', term: normalizeIdentityTerm(hostMatch[0]), text: host });
  addStrong('title', nfc(document.title));
  addStrong('og:title', metaContent('meta[property="og:title"]'));
  addStrong('og:site_name', metaContent('meta[property="og:site_name"]'));

  const metaText = [
    metaContent('meta[name="description"]'),
    metaContent('meta[property="og:description"]'),
    metaContent('meta[name="keywords"]')
  ]
    .filter(Boolean)
    .join(' ');
  const metaTerms = new Set((metaText.match(SOCIAL_CASINO_IDENTITY_TEXT) || []).map(normalizeIdentityTerm));
  return { strong, metaTerms, qualifies: strong.length > 0 || metaTerms.size >= SOCIAL_CASINO_IDENTITY_META_MIN };
}

// Iframe identity from the top tab (hostname + title via GET_TAB_IDENTITY; no meta tags). Same
// regexes as the top frame. (P119)
function findCasinoPageIdentityFromTab(tab) {
  const strong = [];
  let host = '';
  try {
    host = new URL(tab.url).hostname;
  } catch (e) {
    /* malformed/empty URL — no hostname leg */
  }
  const hostMatch = host.match(SOCIAL_CASINO_IDENTITY_HOST);
  if (hostMatch) strong.push({ source: 'top-page hostname', term: normalizeIdentityTerm(hostMatch[0]), text: host });
  const title = nfc(tab.title);
  const titleMatch = title.match(SOCIAL_CASINO_IDENTITY_TEXT);
  if (titleMatch) strong.push({ source: 'top-page title', term: normalizeIdentityTerm(titleMatch[0]), text: title.trim().slice(0, 60) });
  return { strong, metaTerms: new Set(), qualifies: strong.length > 0 };
}

// Any canvas big enough to be a game surface: triggers an iframe's identity lookup and wakes
// blank frames. (P119)
function hasBigCanvas() {
  for (const c of document.querySelectorAll('canvas')) {
    const rect = c.getBoundingClientRect();
    if (rect.width >= BIG_GAME_CANVAS_MIN_SIZE_PX && rect.height >= BIG_GAME_CANVAS_MIN_SIZE_PX) return true;
  }
  return false;
}

// `viewport` = {width, height} to measure dominance against, or null to skip that leg. Top frame:
// its own window. Iframe: the TOP TAB's size — an iframe's own viewport would make any canvas
// filling its iframe (a 300x250 ad) look dominant. (P119)
function findGameCanvas(viewport) {
  const vw = (viewport && viewport.width) || 0;
  const vh = (viewport && viewport.height) || 0;
  const infos = Array.from(document.querySelectorAll('canvas')).map((c) => {
    const rect = c.getBoundingClientRect();
    const info = { id: c.id || '', width: Math.round(rect.width), height: Math.round(rect.height), reason: null };
    if (rect.width < BIG_GAME_CANVAS_MIN_SIZE_PX || rect.height < BIG_GAME_CANVAS_MIN_SIZE_PX) return info;
    if (CANVAS_GAME_NAME_PATTERN.test(`${c.id} ${c.className}`)) {
      info.reason = 'own id/class';
      return info;
    }
    let ancestor = c.parentElement;
    for (let depth = 0; ancestor && depth < CANVAS_ANCESTOR_NAME_DEPTH; depth++, ancestor = ancestor.parentElement) {
      const cls = typeof ancestor.className === 'string' ? ancestor.className : '';
      if (CANVAS_GAME_NAME_PATTERN.test(`${ancestor.id} ${cls}`)) {
        info.reason = `ancestor ${ancestor.tagName.toLowerCase()}${ancestor.id ? '#' + ancestor.id : ''}`;
        return info;
      }
    }
    const aspect = rect.width / rect.height;
    if (
      vw > 0 &&
      vh > 0 &&
      (rect.width * rect.height) / (vw * vh) >= CANVAS_VIEWPORT_AREA_RATIO &&
      aspect >= CANVAS_GAME_ASPECT_MIN &&
      aspect <= CANVAS_GAME_ASPECT_MAX
    ) {
      info.reason = 'viewport-dominant';
    }
    return info;
  });
  return { infos, match: infos.find((i) => i.reason) || null };
}

// Dedupes identical scan logs within a frame (polls re-run the scan every few seconds).
let lastCanvasGameScanLog = null;

// Returns ONLY `signals`, no `elements`: a false positive (a drawing tool, a WebGL demo, a
// dashboard) must never delete or hide anything — badge-only by construction.
// Options: `quiet` suppresses non-qualifying logs, except in a frame containing a <canvas>
// (otherwise nothing says why a real canvas game failed; deduped). `tabIdentity` = the top tab's
// {url, title, width, height}, lets an iframe evaluate path 2. `attributePath: false` skips path 1
// (blank-class frames).
function extractCanvasGameSignals(options) {
  const quiet = !!(options && options.quiet);
  const tabIdentity = (options && options.tabIdentity) || null;
  const runAttributePath = !(options && options.attributePath === false);
  const strongMatches = [];
  const weakMatches = [];
  const seen = new Set();
  const all = runAttributePath ? document.querySelectorAll('*') : [];
  for (let i = 0; i < all.length && i < CANVAS_GAME_SCAN_ELEMENT_CAP; i++) {
    const el = all[i];
    // id/class/onclick VALUES only, never text: attribute naming survives canvas rendering.
    const haystack = [el.id, el.className && String(el.className), el.getAttribute('onclick')]
      .filter(Boolean)
      .join(' ');
    if (!haystack) continue;

    const strong = haystack.match(SOCIAL_CASINO_ATTR_KEYWORDS_STRONG);
    if (strong) {
      const sequence = `<${el.tagName.toLowerCase()}> attribute match (strong): "${strong[0]}"`;
      if (!seen.has(sequence)) {
        seen.add(sequence);
        strongMatches.push({ label: SOCIAL_CASINO_LABEL, sequence, term: strong[0].toLowerCase() });
      }
    }
    const weak = haystack.match(SOCIAL_CASINO_ATTR_KEYWORDS_WEAK);
    if (weak) {
      const sequence = `<${el.tagName.toLowerCase()}> attribute match (weak): "${weak[0]}"`;
      if (!seen.has(sequence)) {
        seen.add(sequence);
        weakMatches.push({ label: SOCIAL_CASINO_LABEL, sequence, term: weak[0].toLowerCase() });
      }
    }
    if (strongMatches.length + weakMatches.length >= 20) break; // same per-page cap as extractSegments()
  }

  const distinctWeakTerms = new Set(weakMatches.map((m) => m.term));
  const attrQualifies = strongMatches.length > 0 || distinctWeakTerms.size >= SOCIAL_CASINO_WEAK_MATCH_MIN;

  // Path 2 (identity + canvas). Iframes use the top tab's identity and size.
  const isTopFrame = window === window.top;
  const canvasCheck = findGameCanvas(
    isTopFrame
      ? { width: window.innerWidth, height: window.innerHeight }
      : tabIdentity
      ? { width: tabIdentity.width, height: tabIdentity.height }
      : null
  );
  const identity = isTopFrame ? findCasinoPageIdentity() : tabIdentity ? findCasinoPageIdentityFromTab(tabIdentity) : null;
  const identityCanvasQualifies = !!(identity && identity.qualifies && canvasCheck.match);

  const identitySignals = [];
  if (identityCanvasQualifies) {
    for (const s of identity.strong) {
      identitySignals.push({ label: SOCIAL_CASINO_LABEL, sequence: `page identity match (${s.source}): "${s.text}"` });
    }
    if (identity.strong.length === 0) {
      identitySignals.push({
        label: SOCIAL_CASINO_LABEL,
        sequence: `page identity match (meta): ${Array.from(identity.metaTerms).join(', ')}`
      });
    }
    // Deliberately no pixel size in the sequence — it changes on every
    // resize, and mergeCanvasGameSignals() dedupes by sequence.
    const m = canvasCheck.match;
    identitySignals.push({
      label: SOCIAL_CASINO_LABEL,
      sequence: `<canvas${m.id ? ' id="' + m.id + '"' : ''}> game canvas (${m.reason})`
    });
  }

  const qualifies = attrQualifies || identityCanvasQualifies;
  const signals = [];
  if (attrQualifies) signals.push(...strongMatches.concat(weakMatches).map(({ label, sequence }) => ({ label, sequence })));
  signals.push(...identitySignals);

  // Logs: qualifying always; non-qualifying unless `quiet`, except a frame containing any <canvas>
  // (deduped).
  if (qualifies || !quiet || canvasCheck.infos.length > 0) {
    const canvasSummary = canvasCheck.infos
      .map((i) => `${i.id ? '#' + i.id : 'canvas'} ${i.width}x${i.height}${i.reason ? ' [' + i.reason + ']' : ' [no match]'}`)
      .join(', ');
    // Canvas verdict, identity verdict and path verdict are logged separately; a "no" names the
    // missing half.
    const identitySummary = !identity
      ? 'not fetched yet (an iframe asks the background only once a big canvas exists)'
      : identity.qualifies
      ? `yes${isTopFrame ? '' : ' (from the top tab: ' + identity.strong.map((s) => s.source).join(', ') + ')'}`
      : `no (${isTopFrame ? 'strong: ' + identity.strong.length + ', meta terms: ' + identity.metaTerms.size + '/' + SOCIAL_CASINO_IDENTITY_META_MIN : 'top tab hostname/title have no casino term'})`;
    const pathMissing = [];
    if (!canvasCheck.match) pathMissing.push('a game canvas');
    if (!identity || !identity.qualifies) pathMissing.push('page identity');
    const pathVerdict = identityCanvasQualifies ? 'QUALIFIES' : `no — missing ${pathMissing.join(' and ')}`;
    const line =
      `[risk-ext] canvas-game scan (frame: ${isTopFrame ? 'top' : 'iframe'}, host: ${location.hostname}): ` +
      `attribute path — ${runAttributePath ? `${strongMatches.length} strong, ${weakMatches.length} weak ` + `(${distinctWeakTerms.size} distinct, need ${SOCIAL_CASINO_WEAK_MATCH_MIN}) — ${attrQualifies ? 'qualifies' : 'no'}` : 'skipped (blank-class frame)'}; ` +
      `identity+canvas path — canvas game: ${canvasCheck.match ? 'YES' : 'no'} ` +
      `(${canvasSummary || 'no <canvas> in this frame'}); identity: ${identitySummary}; ` +
      `path verdict: ${pathVerdict}; overall: ${qualifies ? 'QUALIFIES' : 'does not qualify'}`;
    if (line !== lastCanvasGameScanLog) {
      lastCanvasGameScanLog = line;
      console.log(line, { strongMatches, weakMatches, identity, canvases: canvasCheck.infos });
    }
  }
  return { signals };
}
// === EXTRACTION_CORE_END ===

function aggregate(results) {
  // Max gambling score (P141) per displayed label across segments: one strong sentence counts even
  // inside an unrelated page. Also records that segment's neutral score so renderBadges() can tell a
  // clean "no risk" from a borderline one. (P35)
  const best = {};
  for (const r of results) {
    if (!r) continue;
    const g = gamblingReadingOf(r);
    if (!g.label) continue;
    if (!best[g.label] || g.score > best[g.label].score) {
      // `pooled` is recorded per entry so the badge caveat refers to the displayed segment. (P70)
      best[g.label] = { score: g.score, sequence: r.sequence, neutralScore: g.neutralScore, pooled: !!r.pooled };
    }
  }
  return best;
}

function neutralScoreOf(result) {
  const i = result.labels.indexOf(NEUTRAL_LABEL);
  return i === -1 ? 0 : result.scores[i];
}

// A segment's gambling reading (P141): score = 1 - P(non_gambling), i.e. both gambling labels
// combined, because the model splits probability mass between them on the same content (root cause
// C, P11) — a segment at operator 0.50 / social 0.40 / neutral 0.10 is 90% gambling but no single
// label reached HIGH_CONFIDENCE_THRESHOLD. `label` (display only) is the higher gambling label.
// Needs the full softmax (P140). If the neutral score is missing, the gambling labels' own scores are
// summed instead of reading neutral as 0 (which would make every segment 100% gambling).
function gamblingReadingOf(result) {
  let label = null;
  let labelScore = -1;
  let gamblingSum = 0;
  result.labels.forEach((l, i) => {
    if (l === NEUTRAL_LABEL) return;
    gamblingSum += result.scores[i];
    if (result.scores[i] > labelScore) {
      labelScore = result.scores[i];
      label = l;
    }
  });
  const hasNeutral = result.labels.includes(NEUTRAL_LABEL);
  const neutralScore = neutralScoreOf(result);
  return { label, score: hasNeutral ? 1 - neutralScore : gamblingSum, neutralScore };
}

// Two independent paths (P8): (a) score >= HIGH_CONFIDENCE_THRESHOLD and beats neutral by
// NEUTRAL_MARGIN; (b) a GAMBLING_KEYWORDS match, which needs no margin. Both need score >
// FLAG_THRESHOLD.
function segmentQualifies(score, sequence, neutralScore) {
  if (score <= FLAG_THRESHOLD) return false;
  if (score >= HIGH_CONFIDENCE_THRESHOLD && score - neutralScore >= NEUTRAL_MARGIN) return true;
  return GAMBLING_KEYWORDS.test(sequence);
}

// Text and ads are independent signals with separate decisions and separate badges (P73):
// pooling them hid five removed gambling ads behind a weaker "borderline" text badge.
// Unlike ad matches (removed, so they never reappear), canvas-game matches recur on every rescan,
// so merges dedupe by `sequence`. (P109)
function mergeCanvasGameSignals(existing, fresh) {
  if (fresh.length === 0) return existing;
  const seen = new Set(existing.map((s) => s.sequence));
  const merged = existing.slice();
  for (const s of fresh) {
    if (seen.has(s.sequence)) continue;
    seen.add(s.sequence);
    merged.push(s);
  }
  return merged;
}

function decideAdFlag(imageSignals) {
  if (!imageSignals || imageSignals.length === 0) return null;
  // AD_MATCH_CONFIDENCE >= HIGH_CONFIDENCE_THRESHOLD: one ad signal qualifies alone.
  return { label: imageSignals[0].label, score: AD_MATCH_CONFIDENCE, sequence: imageSignals[0].sequence, source: 'ad' };
}

// The page flags if >= 2 qualifying segments agree, or one reaches HIGH_CONFIDENCE_THRESHOLD.
// Each segment is judged once on its combined gambling score (P141; before, each gambling label was
// judged alone and agreement was counted across both labels, P41): the operator-vs-social-casino
// split is unreliable (the same content swaps which label is on top). The displayed label is the
// segment's higher gambling label (P11). Text results only — see decideAdFlag() for ads.
function decideTextFlag(results) {
  const qualifying = [];
  for (const r of results) {
    if (!r) continue;
    const g = gamblingReadingOf(r);
    if (!g.label || !segmentQualifies(g.score, r.sequence, g.neutralScore)) continue;
    // `pooled` carried through so the badge caveat refers to the displayed segment. (P70)
    qualifying.push({ label: g.label, score: g.score, sequence: r.sequence, pooled: !!r.pooled });
  }

  const hasSoloConfidence = qualifying.some((s) => s.score >= HIGH_CONFIDENCE_THRESHOLD);
  if (qualifying.length < 2 && !hasSoloConfidence) return null;

  const top = qualifying.reduce((a, b) => (b.score > a.score ? b : a));
  return { ...top, source: 'text' };
}

function badgePalette(kind) {
  if (kind === 'flagged') return { background: '#fee2e2', color: '#991b1b', border: '#fca5a5' };
  if (kind === 'borderline') return { background: '#fef3c7', color: '#92400e', border: '#fcd34d' };
  return { background: '#dcfce7', color: '#166534', border: '#86efac' };
}

// Page stylesheets style <button> globally (uppercase, big padding/margins, min-height, display),
// and inline styles only override what they set, so on real sites the badge buttons came out
// uppercase, oversized and misplaced (R122). Every badge/explainer button starts from this reset;
// callers then set their own look.
const BUTTON_STYLE_RESET = {
  display: 'inline-block',
  margin: '0',
  padding: '0',
  border: 'none',
  borderRadius: '0',
  boxShadow: 'none',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  lineHeight: '1.4',
  textTransform: 'none',
  textDecoration: 'none',
  textAlign: 'center',
  letterSpacing: 'normal',
  width: 'auto',
  height: 'auto',
  minWidth: '0',
  minHeight: '0',
  verticalAlign: 'baseline',
  float: 'none',
  cursor: 'pointer'
};
function makeButton(text, style) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  Object.assign(button.style, BUTTON_STYLE_RESET, style);
  return button;
}

// Every badge has its own x (visual, per-page-load; unrelated to the persistent per-origin
// dismiss). The text lives in a child span (badge._textEl) so appending caveat text does not
// clobber the x button.
function makeBadgeElement(text, kind, onClose, why) {
  const badge = document.createElement('div');
  const { background, color, border } = badgePalette(kind);
  Object.assign(badge.style, {
    background,
    color,
    border: `1px solid ${border}`,
    borderRadius: '8px',
    padding: '7px 26px 7px 11px',
    fontSize: '14px', // 12px until R129 (user: too small)
    fontFamily: 'system-ui, sans-serif',
    boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
    maxWidth: '400px',
    position: 'relative',
    // Pinned: page CSS (body line-height, text-align) leaked into the badge on real sites (R122).
    lineHeight: '1.4',
    textAlign: 'left'
  });

  const textEl = document.createElement('span');
  textEl.textContent = text;
  textEl.style.display = 'block'; // so the explainer CTA strip below always starts its own row
  badge.appendChild(textEl);
  badge._textEl = textEl;

  // Explainer CTA (E1; flagged badges, top frame only): a FOOTER STRIP of the badge — same colour
  // family, light tint + thin divider, the question in bold (i18n badge_why / badge_why_ad, a
  // curiosity gap), an outlined "?" on the left and a chevron on the right ("›" closed, "⌄" open),
  // darker tint on hover. A separate element so caveat text appended to _textEl does not touch it.
  // History: an inline "Why?" link wrapped unpredictably and took page CSS (R122); a white pill with
  // a solid red "?" looked out of place (R129 -> R131). makeButton() resets page button CSS.
  if (why) {
    const tint = why.open ? 'rgba(252,165,165,0.45)' : 'rgba(252,165,165,0.22)';
    const whyBtn = makeButton('', {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      // Span the badge edge to edge (badge padding: 7px 26px 7px 11px).
      width: 'calc(100% + 37px)',
      boxSizing: 'border-box',
      margin: '8px -26px -7px -11px',
      padding: '7px 11px',
      background: tint,
      borderTop: '1px solid #fca5a5',
      borderRadius: '0 0 7px 7px',
      color: 'inherit',
      textAlign: 'left',
      fontSize: '13px',
      fontWeight: '700'
    });
    const mark = document.createElement('span');
    mark.textContent = '?';
    mark.setAttribute('aria-hidden', 'true');
    Object.assign(mark.style, {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: '0 0 auto',
      width: '17px',
      height: '17px',
      boxSizing: 'border-box',
      borderRadius: '50%',
      border: '1.5px solid currentColor',
      fontSize: '11px',
      fontWeight: '800',
      lineHeight: '1'
    });
    const label = document.createElement('span');
    label.textContent = why.label;
    label.style.flex = '1 1 auto';
    const chevron = document.createElement('span');
    chevron.textContent = why.open ? '⌄' : '›';
    chevron.setAttribute('aria-hidden', 'true');
    Object.assign(chevron.style, { flex: '0 0 auto', fontSize: '16px', lineHeight: '1' });
    whyBtn.append(mark, label, chevron);
    whyBtn.className = '__risk_ext_why';
    whyBtn.setAttribute('aria-expanded', why.open ? 'true' : 'false');
    whyBtn.addEventListener('mouseenter', () => { whyBtn.style.background = 'rgba(252,165,165,0.5)'; });
    whyBtn.addEventListener('mouseleave', () => { whyBtn.style.background = tint; });
    whyBtn.addEventListener('click', why.onClick);
    badge.appendChild(whyBtn);
  }

  const closeBtn = makeButton('×', {
    position: 'absolute',
    top: '3px',
    right: '5px',
    fontSize: '17px',
    lineHeight: '1',
    padding: '2px 4px'
  });
  closeBtn.setAttribute('aria-label', 'Dismiss');
  closeBtn.addEventListener('click', onClose);
  badge.appendChild(closeBtn);

  return badge;
}

// ---------- Explainer panel (E1/E2, card v2; docs/edu_intervention_proposal.txt section 3) ------
// A panel under a flagged badge: what triggered the flag (quoted, scrollable), then one card from
// edu-cards.js for the flag's category (series tag, title, text, efficacy line, "Xem thêm"). Explains, never blocks. Page-controlled
// text (segment text, ad alt/src, page title) is only ever set via textContent.
const EDU_TRIGGER_MAX_CHARS = 220;

function truncateForDisplay(text, max = EDU_TRIGGER_MAX_CHARS) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

// An ad signal's sequence is diagnostic text (see extractAdSignals()); show its most human part:
// alt, then title, then the image/link address.
function describeAdTrigger(sequence) {
  const seq = String(sequence || '');
  for (const attr of ['alt', 'title', 'src', 'href']) {
    const m = seq.match(new RegExp(`${attr}="([^"]*)"`));
    if (m && m[1].trim()) return truncateForDisplay(m[1]);
  }
  return null;
}

// Canvas-game signals -> e.g. '"Mega Slots" + a large game canvas'. Identity text and attribute
// terms are quoted; the canvas itself is described in words. Deduped, at most 3 parts.
function describeCanvasTrigger(signals, lang) {
  const parts = [];
  let hasCanvas = false;
  for (const signal of signals || []) {
    const seq = String((signal && signal.sequence) || '');
    const quoted = seq.match(/"([^"]+)"/);
    if (/game canvas/.test(seq)) hasCanvas = true;
    else if (/^page identity match \(meta\): /.test(seq)) parts.push(seq.replace(/^page identity match \(meta\): /, ''));
    else if (quoted) parts.push(`"${quoted[1]}"`);
  }
  const unique = [...new Set(parts)].slice(0, 3);
  if (hasCanvas) unique.push(t('edu_canvas_frame', lang));
  return unique.length ? truncateForDisplay(unique.join(' + ')) : null;
}

// Badge kind -> card category (edu-cards.js).
function eduCategoryFor(kind, flag) {
  if (kind === 'ad') return 'ad';
  if (kind === 'canvas_game') return 'social';
  return flag && flag.label === SOCIAL_CASINO_LABEL ? 'social' : 'operator';
}

function buildExplainerPanel({ kind, trigger, category, cardOffset, cardOrder, moreOpen, triggerOpen, lang, onNextCard, onToggleMore, onToggleTrigger, onClose }) {
  const panel = document.createElement('div');
  panel.id = '__risk_ext_explainer';
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', t('edu_heading', lang));
  Object.assign(panel.style, {
    background: '#ffffff',
    color: '#1f2937',
    border: '1px solid #d1d5db',
    borderRadius: '8px',
    padding: '12px 14px',
    fontSize: '14px', // 12px until R129 (user: too small)
    lineHeight: '1.5',
    fontFamily: 'system-ui, sans-serif',
    boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
    maxWidth: '400px',
    boxSizing: 'border-box',
    textAlign: 'left'
  });
  const line = (text, style = {}) => {
    const el = document.createElement('div');
    el.textContent = text;
    Object.assign(el.style, { margin: '0 0 6px 0' }, style);
    panel.appendChild(el);
    return el;
  };

  line(t('edu_heading', lang), { fontWeight: '700', fontSize: '15px' });
  if (trigger) {
    // Collapsed by default (R143): the card is the lesson; the trigger is evidence, one click away
    // for anyone who wants to check why (e.g. on a false alarm).
    const triggerKey = kind === 'ad' ? 'edu_trigger_ad' : kind === 'canvas_game' ? 'edu_trigger_canvas' : 'edu_trigger_text';
    // A pill with an icon and a down/up arrow, so it reads as a control, not a caption (R145: plain
    // grey text looked like a label).
    const toggle = makeButton(`🔍 ${t(triggerKey, lang)} ${triggerOpen ? '▴' : '▾'}`, {
      display: 'inline-block',
      color: '#1d4ed8',
      background: '#eff6ff',
      border: '1px solid #bfdbfe',
      borderRadius: '999px',
      padding: '3px 12px',
      fontSize: '13px',
      fontWeight: '600',
      textAlign: 'left',
      cursor: 'pointer'
    });
    toggle.addEventListener('mouseenter', () => { toggle.style.background = '#dbeafe'; });
    toggle.addEventListener('mouseleave', () => { toggle.style.background = '#eff6ff'; });
    toggle.className = '__risk_ext_explainer_trigger_toggle';
    toggle.setAttribute('aria-expanded', triggerOpen ? 'true' : 'false');
    if (onToggleTrigger) toggle.addEventListener('click', onToggleTrigger);
    const toggleRow = document.createElement('div'); // spacing lives here: buttons keep margin 0
    toggleRow.style.margin = '0 0 6px 0';
    toggleRow.appendChild(toggle);
    panel.appendChild(toggleRow);
    if (triggerOpen) {
      // Capped at ~3 lines with its own scroll bar (R133: a long quote pushed the card down).
      const quote = line(trigger, {
        background: '#f3f4f6',
        borderLeft: '3px solid #9ca3af',
        padding: '4px 6px',
        fontStyle: 'italic',
        maxHeight: '4.6em',
        overflowY: 'auto'
      });
      quote.className = '__risk_ext_explainer_trigger';
    }
  }
  // (The "what this label means" line was removed in R133: it repeated the badge text.)

  // cardOrder (E2 rotation, ids chosen when the panel opened) if given, else library order.
  const libraryCards = typeof eduCardsFor === 'function' ? eduCardsFor(category) : [];
  const cards =
    Array.isArray(cardOrder) && cardOrder.length
      ? cardOrder.map((id) => libraryCards.find((card) => card.id === id)).filter(Boolean)
      : libraryCards;
  if (cards.length > 0) {
    const card = cards[cardOffset % cards.length];
    const cardLang = lang === 'en' ? 'en' : 'vi';
    const cardBox = document.createElement('div');
    cardBox.className = '__risk_ext_explainer_card';
    cardBox.dataset.cardId = card.id;
    Object.assign(cardBox.style, { background: '#eff6ff', borderRadius: '6px', padding: '8px 10px', margin: '0 0 8px 0' });
    // Card v2 (R132, proposal section 3): series tag + number, title, VISIBLE harm text, the efficacy line on
    // its own line with an arrow, then "Xem thêm" (mechanism, numbers, source) behind a toggle.
    const series = document.createElement('div');
    series.className = '__risk_ext_explainer_series';
    const n = typeof eduSeriesNumber === 'function' ? eduSeriesNumber(category, card.id) : 0;
    series.textContent = t(`edu_series_${category}`, lang, { n: n || '' });
    Object.assign(series.style, { fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.04em', color: '#1d4ed8', fontWeight: '600' });
    const title = document.createElement('div');
    title.textContent = card.icon ? `${card.icon} ${card.title[cardLang]}` : card.title[cardLang];
    Object.assign(title.style, { fontWeight: '700', fontSize: '15px', margin: '3px 0' });
    const text = document.createElement('div');
    text.textContent = card.text[cardLang];
    cardBox.append(series, title, text);
    if (card.efficacy) {
      const efficacy = document.createElement('div');
      efficacy.className = '__risk_ext_explainer_efficacy';
      Object.assign(efficacy.style, { display: 'flex', gap: '6px', margin: '6px 0 0 0', fontWeight: '600', color: '#166534' });
      const arrow = document.createElement('span');
      arrow.textContent = '→';
      arrow.setAttribute('aria-hidden', 'true');
      arrow.style.flex = '0 0 auto';
      const words = document.createElement('span');
      words.textContent = card.efficacy[cardLang];
      efficacy.append(arrow, words);
      cardBox.appendChild(efficacy);
    }
    if (card.more) {
      const toggle = makeButton(`${t(moreOpen ? 'edu_less' : 'edu_more', lang)} ${moreOpen ? '⌃' : '›'}`, {
        display: 'block',
        color: '#1d4ed8',
        fontSize: '13px',
        fontWeight: '600',
        textAlign: 'left'
      });
      toggle.className = '__risk_ext_explainer_more_toggle';
      toggle.setAttribute('aria-expanded', moreOpen ? 'true' : 'false');
      if (onToggleMore) toggle.addEventListener('click', onToggleMore);
      const toggleRow = document.createElement('div'); // spacing lives here: buttons keep margin 0
      toggleRow.style.margin = '6px 0 0 0';
      toggleRow.appendChild(toggle);
      cardBox.appendChild(toggleRow);
      if (moreOpen) {
        const more = document.createElement('div');
        more.className = '__risk_ext_explainer_more';
        more.textContent = card.more[cardLang];
        Object.assign(more.style, { margin: '4px 0 0 0', color: '#374151' });
        const source = document.createElement('div');
        const sourceText = typeof card.source === 'string' ? card.source : card.source[cardLang];
        source.textContent = t('edu_source', lang, { source: sourceText });
        Object.assign(source.style, { fontSize: '12px', color: '#6b7280', marginTop: '4px' });
        cardBox.append(more, source);
      }
    }
    panel.appendChild(cardBox);
  }

  const buttons = document.createElement('div');
  Object.assign(buttons.style, { display: 'flex', gap: '6px', justifyContent: 'flex-end' });
  const button = (text, onClick) => {
    const b = makeButton(text, {
      background: '#f9fafb',
      color: '#374151',
      border: '1px solid #d1d5db',
      borderRadius: '6px',
      padding: '4px 10px',
      fontSize: '13px',
      fontFamily: 'system-ui, sans-serif'
    });
    b.addEventListener('click', onClick);
    buttons.appendChild(b);
    return b;
  };
  if (cards.length > 1) button(t('edu_next_tip', lang), onNextCard).className = '__risk_ext_explainer_next';
  button(t('edu_close', lang), onClose).className = '__risk_ext_explainer_close';
  panel.appendChild(buttons);
  return panel;
}

// Badge messages start with a capital letter in every language (R133: only the VI ad badge did).
// Labels stay lowercase in i18n.js because badge_borderline also uses them mid-sentence.
function capitalizeFirst(text) {
  const str = String(text || '');
  return str.charAt(0).toLocaleUpperCase() + str.slice(1);
}

// One flex container stacks the badges (no fixed offsets, so they cannot overlap): ad,
// canvas-game, then content (flagged / borderline / clean). `lang` picks the i18n table; internal
// labels stay the English classifier strings and displayLabel() (i18n.js) translates them for
// display. dismissedKinds ('ad' | 'canvas_game' | 'content') and onDismissBadge(kind): this runs
// on every rescan, so the caller owns the Set — otherwise a closed badge would be resurrected.
// `explainer` (optional, top frame only; E1): { openKind, cardOffset, cardOrder, canvasSignals, onToggle(kind),
// onNextCard(), onClose() } — caller-owned for the same reason. Without it (iframes, tests, or
// edu-cards.js not loaded) no explainer CTA is shown.
function renderBadges(best, adFlag, textFlag, canvasGameFlag, untranslatableCount, lang, dismissedKinds, onDismissBadge, explainer, uncheckedCount = 0) {
  const existingContainer = document.getElementById('__risk_ext_badge_container');
  if (existingContainer) existingContainer.remove();

  const children = [];
  const explainerOn = !!explainer && typeof eduCardsFor === 'function';
  const whyFor = (kind) =>
    explainerOn ? { label: t(kind === 'ad' ? 'badge_why_ad' : 'badge_why', lang), open: explainer.openKind === kind, onClick: () => explainer.onToggle(kind) } : undefined;
  const pushExplainer = (kind, flag, trigger) => {
    if (!explainerOn || explainer.openKind !== kind) return;
    children.push(
      buildExplainerPanel({
        kind,
        trigger,
        category: eduCategoryFor(kind, flag),
        cardOffset: explainer.cardOffset || 0,
        cardOrder: explainer.cardOrder,
        moreOpen: !!explainer.moreOpen,
        onToggleMore: explainer.onToggleMore,
        triggerOpen: !!explainer.triggerOpen,
        onToggleTrigger: explainer.onToggleTrigger,
        lang,
        onNextCard: explainer.onNextCard,
        onClose: explainer.onClose
      })
    );
  };

  if (adFlag && !dismissedKinds.has('ad')) {
    children.push(
      makeBadgeElement(
        `⚠️ ${capitalizeFirst(t('badge_ad_flagged', lang, { score: (adFlag.score * 100).toFixed(0) }))}`,
        'flagged',
        () => onDismissBadge('ad'),
        whyFor('ad')
      )
    );
    pushExplainer('ad', adFlag, describeAdTrigger(adFlag.sequence));
  }

  // Own badge and dismiss kind: the ad wording ("this page itself may not be a gambling site") is
  // wrong for a canvas game, which IS the gambling content.
  if (canvasGameFlag && !dismissedKinds.has('canvas_game')) {
    children.push(
      makeBadgeElement(
        `⚠️ ${capitalizeFirst(t('badge_canvas_game_flagged', lang, { score: (canvasGameFlag.score * 100).toFixed(0) }))}`,
        'flagged',
        () => onDismissBadge('canvas_game'),
        whyFor('canvas_game')
      )
    );
    pushExplainer(
      'canvas_game',
      canvasGameFlag,
      describeCanvasTrigger(explainerOn && explainer.canvasSignals ? explainer.canvasSignals : [canvasGameFlag], lang)
    );
  }

  let topLabel = null;
  let topScore = -1;
  let topNeutralScore = 0;
  let topPooled = false;
  if (best) {
    for (const [label, info] of Object.entries(best)) {
      if (info.score > topScore) {
        topScore = info.score;
        topLabel = label;
        topNeutralScore = info.neutralScore || 0;
        topPooled = !!info.pooled;
      }
    }
  }
  const isFlagged = !!textFlag;
  // Skip the content badge only when there is no text flag AND no classifier data.
  if ((isFlagged || topLabel !== null) && !dismissedKinds.has('content')) {
    const displayLabelInternal = isFlagged ? textFlag.label : topLabel;
    const displayScore = isFlagged ? textFlag.score : topScore;
    const translatedLabel = displayLabel(displayLabelInternal, lang);
    // Borderline (P35): a "no risk" reading where the top score lost to neutral by less than
    // NEUTRAL_MARGIN (or beat it without qualifying). Display only. Was `top - neutral < margin`,
    // true whenever top LOST at all, so every clean page read "borderline" — hidden until P140
    // gave clean pages scores (fixed R88, P144).
    const isBorderline = !isFlagged && topLabel !== null && topNeutralScore - topScore < NEUTRAL_MARGIN;

    const contentBadge = makeBadgeElement(
      isFlagged
        ? `⚠️ ${capitalizeFirst(t('badge_content_flagged', lang, { label: translatedLabel, score: (displayScore * 100).toFixed(0) }))}`
        : isBorderline
        ? `⚠️ ${capitalizeFirst(t('badge_borderline', lang, { label: translatedLabel, score: (displayScore * 100).toFixed(0) }))}`
        : `✓ ${capitalizeFirst(t('badge_clean', lang, { score: (displayScore * 100).toFixed(0) }))}`,
      isFlagged ? 'flagged' : isBorderline ? 'borderline' : 'clean',
      () => onDismissBadge('content'),
      isFlagged ? whyFor('content') : undefined // borderline/clean: nothing to explain yet
    );
    // Segments that needed translation but could not get it are skipped (root cause O), so the
    // reading may be incomplete. Appended to _textEl.
    // Only untranslatableCount (a model the popup can download) gets the "click the toolbar icon"
    // instruction; other failures (unsupported language, failed translation) get a plain note (R144).
    const countPhraseFor = (n) => (lang === 'vi' ? `${n} đoạn văn bản` : `${n} segment${n > 1 ? 's' : ''}`);
    if (untranslatableCount > 0) {
      contentBadge._textEl.textContent += t('badge_untranslatable', lang, { countPhrase: countPhraseFor(untranslatableCount) });
    }
    if (uncheckedCount > 0) {
      contentBadge._textEl.textContent += t('badge_unchecked', lang, { countPhrase: countPhraseFor(uncheckedCount) });
    }
    // Pooled caveat (P31, P70): shown only if the DISPLAYED segment was pooled.
    const displayIsPooled = isFlagged ? !!textFlag.pooled : topPooled;
    if (displayIsPooled) {
      contentBadge._textEl.textContent += t('badge_pooled', lang);
    }
    children.push(contentBadge);
    if (isFlagged) pushExplainer('content', textFlag, truncateForDisplay(textFlag.sequence));
  }

  if (children.length === 0) return;

  // Offer the per-origin dismiss only when something was flagged or acted on (P97), including a
  // canvas-game-only flag (P137). Top frame only: an iframe's fallback badge would dismiss the
  // iframe's own hostname (e.g. a game CDN), not the site the user is on.
  if ((adFlag || isFlagged || canvasGameFlag) && window === window.top) {
    const dismissButton = makeButton(t('badge_dismiss', lang), {
      background: 'rgba(255,255,255,0.9)',
      color: '#374151',
      border: '1px solid #d1d5db',
      borderRadius: '6px',
      padding: '4px 10px',
      fontSize: '13px',
      fontFamily: 'system-ui, sans-serif'
    });
    dismissButton.addEventListener('click', dismissCurrentOrigin);
    children.push(dismissButton);
  }

  const container = document.createElement('div');
  container.id = '__risk_ext_badge_container';
  Object.assign(container.style, {
    position: 'fixed',
    bottom: '12px',
    right: '12px',
    zIndex: 2147483647,
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    alignItems: 'flex-end'
  });
  children.forEach((child) => container.appendChild(child));
  // P119: a blank-class frame mid document.write() can briefly have no <body>.
  if (!document.body) return;
  document.body.appendChild(container);
}

(function main() {
  // Non-top frames run ONLY canvas-game detection (P112): the full pipeline in every iframe
  // produced duplicate badges and multiplied classify requests. An iframe's ads are still covered —
  // the top frame's extractAdSignals() scans <img>/<iframe> elements from its own perspective.
  const isTopFrame = window === window.top;
  // Logged unconditionally, before anything can return early: distinguishes "content.js never ran
  // in this frame" from "ran, found nothing". Check the right frame in the DevTools console context
  // dropdown.
  // Blank-class frames (document.write/srcdoc/about:blank — ad iframes constantly) stay silent
  // until a <canvas> shows up; every other frame logs here. (P119)
  const blankFrame = !isTopFrame && isBlankClassFrame();
  const logContentScriptStartup = (note) =>
    console.log(`[risk-ext] content script running — frame: ${isTopFrame ? 'top' : 'iframe'}${note ? ' (' + note + ')' : ''}, url: ${location.href}`);
  if (!blankFrame) logContentScriptStartup();

  // Checked before any scanning (P97): a dismissed origin gets neither ad removal nor text
  // classification (the motivating false positive was ad removal). Costs one async storage read per
  // page load. In a non-top frame `location.hostname` is the frame's own; a dismissed TOP origin
  // silences iframe badges through the relay answer below (P120), though iframes still scan.
  // Top-frame relay listener (P120), registered before the whitelist read and runMain() so an
  // iframe that reports early gets a definite answer: {handled:true} once taken (or when this origin
  // is dismissed), {handled:false} while runMain() has not started, so the iframe retries instead
  // of showing a duplicate badge.
  let topOriginDismissed = false;
  let topRelayHandler = null; // set by runMain()
  if (isTopFrame) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || message.target !== 'top-frame' || message.type !== 'CANVAS_GAME_FROM_IFRAME') return false;
      if (topOriginDismissed) sendResponse({ handled: true });
      else if (topRelayHandler) {
        topRelayHandler(message);
        sendResponse({ handled: true });
      } else sendResponse({ handled: false });
      return false;
    });
  }

  chrome.storage.local.get(WHITELIST_STORAGE_KEY, (result) => {
    const whitelist = (result && result[WHITELIST_STORAGE_KEY]) || {};
    if (whitelist[location.hostname]) {
      console.log(`[risk-ext] P97: "${location.hostname}" is dismissed — skipping all scanning`);
      topOriginDismissed = true;
      return;
    }
    if (isTopFrame) {
      runMain();
    } else {
      runIframeCanvasGameOnly(blankFrame, logContentScriptStartup);
    }
  });

  // Classifies a frame by its <iframe> element, NOT location.href (a document.write frame reads
  // about:blank at injection and later the parent's URL). window.frameElement is accessible for
  // same-origin frames (all blank-class ones) and null for cross-origin http frames; a sandboxed
  // frame without allow-same-origin also reads null and is treated as an ordinary frame (the safe
  // side).
  function isBlankClassFrame() {
    try {
      const frameEl = window.frameElement;
      if (!frameEl) return false;
      if (frameEl.hasAttribute('srcdoc')) return true;
      const src = frameEl.getAttribute('src');
      return !src || /^\s*(about:|javascript:|data:|blob:)/i.test(src);
    } catch (e) {
      return false;
    }
  }

  // Shared canvas-game poll (top frame and iframes). The signals are not reliably announced by DOM
  // mutations — a responsive canvas resizes via style, <title> lives in <head> (the observer watches
  // <body>), a WebGL game rarely touches the DOM — so a timed poll is used. Stops when anything
  // qualifies, after the duration, or when scan() returns 'sleep' (a frame too small to hold a game;
  // woken by its own `resize`). The first tick comes one interval after start(), which doubles as the
  // delay before a blank-class frame does any work (an ad the top frame removes fast is destroyed
  // before it runs). Placeholder values.
  function createCanvasGamePoller({ isIdentified, scan }) {
    const CANVAS_GAME_POLL_INTERVAL_MS = 3000;
    const CANVAS_GAME_POLL_DURATION_MS = 5 * 60 * 1000;
    let timer = null;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      stop();
      if (isIdentified()) return; // already identified — nothing to poll for
      const startedAt = Date.now();
      timer = setInterval(() => {
        if (isIdentified() || Date.now() - startedAt > CANVAS_GAME_POLL_DURATION_MS) {
          stop();
          return;
        }
        if (scan() === 'sleep') stop();
      }, CANVAS_GAME_POLL_INTERVAL_MS);
    };
    return { start, stop, isRunning: () => timer !== null };
  }

  // Minimal by design: no text extraction, no ad scan, no recordExposure() (the log is keyed by the
  // visited site, not an embedded frame's hostname).
  // Identity (P119): an iframe cannot read the top page's title/hostname, so once a big canvas
  // exists it asks the background (GET_TAB_IDENTITY, from sender.tab) and evaluates path 2 from
  // that — only when a big canvas exists, retried each tick until identified.
  // Blank-class frames (`blank`, P119) self-gate, because match_about_blank puts this script in
  // every document.write/srcdoc/about:blank frame: no work for the first poll interval, no attribute
  // path, sleep while the frame's viewport is smaller than a game, nothing until a <canvas> exists,
  // no startup log until then. A scan costs only ~0.1-0.6 ms; per-frame footprint and console noise
  // were the concern.
  function runIframeCanvasGameOnly(blank, logStartup) {
    let latestCanvasGameSignals = [];
    let dismissedBadgeKinds = new Set();
    let uiLanguage = DEFAULT_UI_LANGUAGE;
    let activated = !blank; // non-blank frames already logged their startup line
    let identityRequestInFlight = false;

    // The badge is shown by the TOP frame (P120: one stack per page — an iframe badge used to
    // overlap the top frame's). This frame's own badge is only a fallback for when the top cannot
    // take it, retried a few times.
    let relayedToTop = false;
    let relayRetriesLeft = 10;
    let relayRetryTimer = null;

    function render() {
      const canvasGameFlag = decideAdFlag(latestCanvasGameSignals);
      renderBadges(null, null, null, canvasGameFlag, 0, uiLanguage, dismissedBadgeKinds, (kind) => {
        dismissedBadgeKinds.add(kind);
        render();
      });
    }

    function relayToTop(op, signals, callback) {
      try {
        chrome.runtime.sendMessage(
          { target: 'background', type: 'RELAY_CANVAS_GAME', op, signals: signals.map(({ label, sequence }) => ({ label, sequence })) },
          (response) => callback(!chrome.runtime.lastError && !!response && response.handled === true)
        );
      } catch (e) {
        callback(false); // e.g. extension context invalidated
      }
    }

    function reportToTop() {
      clearTimeout(relayRetryTimer);
      relayToTop('set', latestCanvasGameSignals, (handled) => {
        relayedToTop = handled;
        if (handled) {
          renderBadges(null, null, null, null, 0, uiLanguage, dismissedBadgeKinds, () => {}); // drop any fallback badge
          return;
        }
        render(); // fallback: show it here rather than nowhere
        if (relayRetriesLeft-- > 0) relayRetryTimer = setTimeout(reportToTop, 3000);
      });
    }

    chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY, (result) => {
      if (result && result[UI_LANGUAGE_STORAGE_KEY] && result[UI_LANGUAGE_STORAGE_KEY] !== uiLanguage) {
        uiLanguage = result[UI_LANGUAGE_STORAGE_KEY];
        if (latestCanvasGameSignals.length > 0 && !relayedToTop) render(); // nothing on screen to re-label otherwise
      }
    });

    // Once identified there is nothing left to learn (decideAdFlag reads signals[0]). (P115)
    const isIdentified = () => latestCanvasGameSignals.length > 0;

    const requestTabIdentity = (callback) => {
      try {
        chrome.runtime.sendMessage({ target: 'background', type: 'GET_TAB_IDENTITY' }, (response) => {
          if (chrome.runtime.lastError || !response || !response.ok) callback(null);
          else callback(response);
        });
      } catch (e) {
        callback(null); // e.g. extension context invalidated by a reload — retried next tick
      }
    };

    const applyFresh = (tabIdentity) => {
      const fresh = extractCanvasGameSignals({ quiet: true, tabIdentity, attributePath: !blank }).signals;
      const merged = mergeCanvasGameSignals(latestCanvasGameSignals, fresh);
      if (merged.length > latestCanvasGameSignals.length) {
        latestCanvasGameSignals = merged;
        reportToTop();
      }
    };

    const scan = () => {
      if (blank) {
        if (window.innerWidth < BIG_GAME_CANVAS_MIN_SIZE_PX || window.innerHeight < BIG_GAME_CANVAS_MIN_SIZE_PX) return 'sleep';
        if (!document.querySelector('canvas')) return undefined;
        if (!activated) {
          activated = true;
          logStartup('blank-class frame, activated: a <canvas> exists');
        }
      }
      if (!hasBigCanvas()) {
        applyFresh(null); // ordinary frames: attribute path; blank frames: cheap no-op
        return undefined;
      }
      if (identityRequestInFlight) return undefined;
      identityRequestInFlight = true;
      requestTabIdentity((tabIdentity) => {
        identityRequestInFlight = false;
        applyFresh(tabIdentity);
      });
      return undefined;
    };

    const poller = createCanvasGamePoller({ isIdentified, scan });
    if (!blank) scan(); // ordinary frames scan immediately, as before; blank-class ones wait one interval
    poller.start();

    // A blank frame that was too small sleeps; its own resize (an ad slot expanding into a game)
    // wakes it.
    window.addEventListener('resize', () => {
      if (!isIdentified() && !poller.isRunning()) poller.start();
    });

    // Remove this frame's badge from the top frame when this document goes away. A bfcache entry
    // (persisted) is skipped: the top page restores with its state intact.
    window.addEventListener('pagehide', (event) => {
      if (event.persisted || !relayedToTop) return;
      relayToTop('clear', [], () => {});
    });

    // bfcache restore does not re-run this script (same as the top frame's pageshow handler). (P83)
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted || isIdentified()) return;
      scan();
      if (!poller.isRunning()) poller.start();
    });
  }

  function runMain() {
    const segments = extractSegments();

    // Mutable state render() closes over, updated by the classify round trip and ad rescans.
    const initialAds = extractAdSignals();
    let latestImageSignals = initialAds.signals;
    // Separate accumulator (P109): no `elements`, so nothing to pass to removeAdElements().
    // Rescanned with ads at the debounced/route-change points, not the per-mutation fast path (that
    // one exists for lazy-loaded ad creatives).
    let latestCanvasGameSignals = extractCanvasGameSignals().signals;
    // Signals reported by iframes (frameId -> signals), shown here so the page has ONE badge stack.
    // Not cleared on SPA route change: an iframe's lifecycle governs (it sends 'clear' on unload).
    // (P120)
    const relayedCanvasGameSignals = new Map();
    let latestResults = [];
    let latestUntranslatableCount = 0;
    let latestUncheckedCount = 0; // R144
    // Guards the 'flagged' check so a page/route considers counting at most once; reset on SPA
    // route change (P96). Whether it actually counts is decided by the background (P152).
    let exposureLoggedForThisPage = false;
    // What classifySegments() was last called with — lets the debounced rescan skip unchanged
    // text. (P91)
    let lastClassifiedSegmentsKey = null;
    // Late-boot reclassify retries left; reset per route. (P91)
    let textReclassifyAttemptsRemaining = TEXT_RECLASSIFY_MAX_ATTEMPTS;
    // Bumped per classifySegments() call; a response applies only if it is still the latest (a
    // stale one would overwrite newer state). (P90)
    let classifyRequestId = 0;
    // Default until the stored language loads, then re-render. (P78)
    let uiLanguage = DEFAULT_UI_LANGUAGE;
    // Badge kinds the user closed with the x. renderBadges() rebuilds on every rescan, so closes are
    // remembered here; reset on SPA route change. Visual only: unrelated to the per-origin dismiss,
    // and recordExposure() uses the raw flags.
    let dismissedBadgeKinds = new Set();
    // E1 explainer: which badge's panel is open and which card it shows. Lives here because
    // renderBadges() rebuilds the stack on every rescan; reset on SPA route change.
    let explainerOpenKind = null;
    let explainerCardOffset = 0;
    // E2: card ids in the order chosen when the panel opened (orderEduCards), and when it opened
    // (for the dismissed-fast counter).
    let explainerCardOrder = null;
    let explainerOpenedAt = 0;
    // Card v2: is the shown card's "Xem thêm" open? Reset whenever the shown card changes.
    let explainerMoreOpen = false;
    let explainerTriggerOpen = false; // R143: trigger quote collapsed by default
    removeAdElements(initialAds.elements); // P49 — see removeAdElements()'s own comment

    // Flagged visible time (P142, Initiative 2 PR-1): accrues only while the page/route's CONTENT is
    // flagged (text or canvas game, not ads — R117; raw flags, closing a badge does not stop it)
    // AND the tab is visible, and is added to
    // exposureLog[host][today].flaggedVisibleMs by flushes on visibilitychange->hidden, pagehide and
    // every VISIBLE_TIME_FLUSH_INTERVAL_MS. The pagehide flush survives tab close / reload because
    // the background does the write (P153); if the page dies without pagehide (crash, kill), at most
    // one interval is lost. A flush credits all its time to the flush's
    // day, even across midnight. Top frame only (runMain), like every exposure count.
    const VISIBLE_TIME_FLUSH_INTERVAL_MS = 15000; // placeholder
    let pageFlagged = false; // from the latest render()
    let flaggedVisibleSince = null; // Date.now() when the current accrual stretch began, or null
    let unflushedFlaggedVisibleMs = 0;
    // Shadow-mode risk score (P143, PR-2): logged after each exposure write for this origin, never
    // shown or acted on. Deduped on tier + whole score, since visible time nudges the score each flush.
    let lastShadowRiskLogKey = null;

    function updateFlaggedVisibleAccrual() {
      const accrue = pageFlagged && document.visibilityState === 'visible';
      if (accrue && flaggedVisibleSince === null) {
        flaggedVisibleSince = Date.now();
      } else if (!accrue && flaggedVisibleSince !== null) {
        unflushedFlaggedVisibleMs += Date.now() - flaggedVisibleSince;
        flaggedVisibleSince = null;
      }
    }

    function flushFlaggedVisibleMs() {
      if (flaggedVisibleSince !== null) {
        const now = Date.now();
        unflushedFlaggedVisibleMs += now - flaggedVisibleSince;
        flaggedVisibleSince = now;
      }
      const ms = Math.round(unflushedFlaggedVisibleMs);
      unflushedFlaggedVisibleMs = 0;
      if (ms > 0) recordExposure('flaggedVisibleMs', ms, logShadowRiskScore);
    }

    function logShadowRiskScore(originLog) {
      if (typeof computeRiskScore !== 'function') return; // risk-score.js not loaded (e.g. synthetic tests)
      const result = computeRiskScore(originLog, new Date());
      const key = `${result.tier}|${Math.round(result.score)}`;
      if (key === lastShadowRiskLogKey) return;
      lastShadowRiskLogKey = key;
      console.log(
        `[risk-ext] risk score (shadow, P143): ${result.score.toFixed(1)} (tier ${result.tier}) for ${location.hostname}`,
        { score: result.score, tier: result.tier, breakdown: result.breakdown }
      );
    }

    document.addEventListener('visibilitychange', () => {
      updateFlaggedVisibleAccrual();
      if (document.visibilityState === 'hidden') flushFlaggedVisibleMs();
    });
    // Flush, then stop the stretch: Date.now() keeps running while a page sits in the bfcache, and
    // that time must not be credited on restore (pageshow restarts the accrual).
    window.addEventListener('pagehide', () => {
      flushFlaggedVisibleMs();
      flaggedVisibleSince = null;
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) updateFlaggedVisibleAccrual();
    });
    setInterval(flushFlaggedVisibleMs, VISIBLE_TIME_FLUSH_INTERVAL_MS);

    function render() {
      const adFlag = decideAdFlag(latestImageSignals);
      const textFlag = decideTextFlag(latestResults);
      // decideAdFlag() is source-agnostic, so it is reused for canvas-game signals.
      const canvasGameFlag = decideAdFlag(latestCanvasGameSignals.concat(...relayedCanvasGameSignals.values()));
      // Behavioural exposure = what the current route itself IS, not the ads on it: the text
      // classifier's flag OR the rule-based canvas-game flag (attribute / identity+canvas paths,
      // incl. games relayed from iframes, e.g. Facebook Instant Games). Gambling
      // ads are left out (R117): they appear on many unrelated sites (pirate film/anime sites
      // especially) and are removed before the user sees them, so they say little about the
      // user's own behaviour; removed ads are still counted in adsRemoved (popup). The badge still
      // uses adFlag.
      const contentFlag = !!(textFlag || canvasGameFlag);
      // Considered at most once per page/route, from the RAW flags (closing a badge does not erase
      // a finding) (P96); the background counts it at most once per tab + host per 30 min (P152).
      if (contentFlag && !exposureLoggedForThisPage) {
        exposureLoggedForThisPage = true;
        recordExposure('flagged', 1, logShadowRiskScore, true); // P143
      }
      pageFlagged = contentFlag; // P142
      updateFlaggedVisibleAccrual();
      renderBadges(
        aggregate(latestResults),
        adFlag,
        textFlag,
        canvasGameFlag,
        latestUntranslatableCount,
        uiLanguage,
        dismissedBadgeKinds,
        (kind) => {
          dismissedBadgeKinds.add(kind);
          if (explainerOpenKind === kind) closeExplainer();
          render();
        },
        {
          openKind: explainerOpenKind,
          cardOffset: explainerCardOffset,
          cardOrder: explainerCardOrder,
          moreOpen: explainerMoreOpen,
          triggerOpen: explainerTriggerOpen,
          onToggleTrigger: () => {
            explainerTriggerOpen = !explainerTriggerOpen;
            render();
          },
          onToggleMore: () => {
            explainerMoreOpen = !explainerMoreOpen;
            const cardId = shownExplainerCardId();
            if (explainerMoreOpen) updateEduStorage((history, stats) => ({ history, stats: recordEduEvent(stats, 'expanded', cardId) }));
            render();
          },
          canvasSignals: latestCanvasGameSignals.concat(...relayedCanvasGameSignals.values()),
          onToggle: (kind) => {
            if (explainerOpenKind === kind) closeExplainer();
            else openExplainer(kind);
            render();
          },
          onNextCard: () => {
            explainerCardOffset++;
            explainerMoreOpen = false;
            if (explainerCardOrder && explainerCardOrder.length) {
              const id = explainerCardOrder[explainerCardOffset % explainerCardOrder.length];
              updateEduStorage((history, stats) => ({
                history: recordEduCardShown(history, id, Date.now()),
                stats: recordEduEvent(recordEduEvent(stats, 'next'), 'shown', id)
              }));
            }
            render();
          },
          onClose: () => {
            closeExplainer();
            render();
          }
        },
        latestUncheckedCount
      );
    }

    // E2 card rotation + local counters (edu-cards.js; proposal section 4). Kept in memory so a panel
    // opens on its rotated card at once (no flash of the library-order card), loaded once per page and
    // refreshed from storage.onChanged when another tab writes. Every change is written through to
    // chrome.storage.local; concurrent tabs can still race a write (a lost count or a repeated card,
    // accepted — nothing here gates behaviour).
    let eduHistory = {};
    let eduStats = {};
    const eduEnabled = typeof orderEduCards === 'function';
    if (eduEnabled) {
      try {
        chrome.storage.local.get([EDU_HISTORY_STORAGE_KEY, EDU_STATS_STORAGE_KEY], (result) => {
          eduHistory = (result && result[EDU_HISTORY_STORAGE_KEY]) || eduHistory;
          eduStats = (result && result[EDU_STATS_STORAGE_KEY]) || eduStats;
        });
        if (chrome.storage.onChanged) {
          chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local') return;
            if (changes[EDU_HISTORY_STORAGE_KEY]) eduHistory = changes[EDU_HISTORY_STORAGE_KEY].newValue || {};
            if (changes[EDU_STATS_STORAGE_KEY]) eduStats = changes[EDU_STATS_STORAGE_KEY].newValue || {};
          });
        }
      } catch (e) {
        // extension context invalidated: panels still work, rotation just is not remembered
      }
    }
    function updateEduStorage(mutate) {
      if (!eduEnabled) return;
      const next = mutate(eduHistory, eduStats);
      eduHistory = next.history;
      eduStats = next.stats;
      try {
        chrome.storage.local.set({ [EDU_HISTORY_STORAGE_KEY]: eduHistory, [EDU_STATS_STORAGE_KEY]: eduStats });
      } catch (e) {
        // as above
      }
    }

    function openExplainer(kind) {
      explainerOpenKind = kind;
      explainerCardOffset = 0;
      explainerMoreOpen = false;
      explainerTriggerOpen = false;
      explainerCardOrder = null;
      explainerOpenedAt = Date.now();
      if (!eduEnabled) return;
      const category = eduCategoryFor(kind, kind === 'content' ? decideTextFlag(latestResults) : null);
      explainerCardOrder = orderEduCards(category, eduHistory).map((card) => card.id);
      const first = explainerCardOrder[0];
      if (first) {
        updateEduStorage((history, stats) => ({
          history: recordEduCardShown(history, first, Date.now()),
          stats: recordEduEvent(recordEduEvent(stats, 'opened'), 'shown', first)
        }));
      }
    }

    // The card currently shown in the open panel (rotation order, or library order as a fallback).
    function shownExplainerCardId() {
      if (explainerCardOrder && explainerCardOrder.length) return explainerCardOrder[explainerCardOffset % explainerCardOrder.length];
      return null;
    }

    function closeExplainer() {
      if (explainerOpenKind !== null && Date.now() - explainerOpenedAt < EDU_CLOSED_FAST_MS) {
        const cardId = shownExplainerCardId();
        updateEduStorage((history, stats) => ({ history, stats: recordEduEvent(stats, 'closedFast', cardId) }));
      }
      explainerOpenKind = null;
      explainerCardOrder = null;
      explainerMoreOpen = false;
      explainerTriggerOpen = false;
    }

    chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY, (result) => {
      if (result && result[UI_LANGUAGE_STORAGE_KEY] && result[UI_LANGUAGE_STORAGE_KEY] !== uiLanguage) {
        uiLanguage = result[UI_LANGUAGE_STORAGE_KEY];
        render();
      }
    });

    // Accumulate ad signals (never replace: removed elements do not reappear in later scans).
    function addAdSignals(signals) {
      if (signals.length === 0) return;
      latestImageSignals = latestImageSignals.concat(signals);
      render();
    }

    function rescanAds() {
      const fresh = extractAdSignals();
      removeAdElements(fresh.elements);
      addAdSignals(fresh.signals);
    }

    // Merge with dedupe: nothing is removed for canvas games, so the same match recurs on every scan.
    function scanCanvasGame(options) {
      const merged = mergeCanvasGameSignals(latestCanvasGameSignals, extractCanvasGameSignals(options).signals);
      if (merged.length > latestCanvasGameSignals.length) {
        latestCanvasGameSignals = merged;
        render();
      }
    }

    topRelayHandler = (message) => {
      if (message.op === 'clear') relayedCanvasGameSignals.delete(message.frameId);
      else {
        const clean = (Array.isArray(message.signals) ? message.signals : [])
          .filter((s) => s && typeof s.label === 'string')
          .map((s) => ({ label: s.label, sequence: String(s.sequence || '') }));
        if (clean.length > 0) relayedCanvasGameSignals.set(message.frameId, clean);
      }
      render();
    };

    // Render immediately so the ad badge does not wait for text classification (seconds on the
    // first model download). (P73)
    render();

    // Path 2 needs live re-measurement (responsive canvas, late <title>). Restarted on SPA route
    // change. (P117)
    const canvasGamePoller = createCanvasGamePoller({
      isIdentified: () => latestCanvasGameSignals.length > 0,
      scan: () => scanCanvasGame({ quiet: true })
    });
    canvasGamePoller.start();

    // Lazy ad networks inject creatives after document_idle, so a one-shot scan misses them (root
    // cause N, P37). A MutationObserver re-checks ad signals (cheap, synchronous, no NLI), debounced
    // 500 ms, for ~2 minutes (P55; a site that re-inserts removed ads forever can still outlast it).
    // removeAdElements() runs on EVERY debounced pass, not only when the signal count rises: a site
    // that removes N ads and re-inserts N replacements never raises the count (P54, root cause Z).
    // Named and re-callable so a bfcache restore can start a fresh window (P83).
    function watchForLateAds() {
      let debounceTimer = null;
      const observer = new MutationObserver((mutations) => {
        // Fast path, run synchronously on every mutation batch: newly added or newly identifiable
        // <img>/<iframe> elements are evaluated and removed at once instead of waiting for the debounce
        // (P57). Attribute changes are observed too, since lazy-load scripts set alt/src after insertion
        // (P60). Matches are recorded and rendered (P73: they used to be removed without the badge ever
        // learning of them, and the debounced scan then found nothing left). Cluster inference (P48) needs
        // the full candidate list, so it stays on the debounced path.
        const fastPathMatches = [];
        const fastPathSignals = [];
        const consider = (el) => {
          const evaluation = evaluateAdCandidate(el);
          if (!evaluation.qualifies) return;
          fastPathMatches.push(el);
          fastPathSignals.push(evaluation.signal);
        };
        for (const mutation of mutations) {
          if (mutation.type === 'attributes') {
            const el = mutation.target;
            if (el.nodeType === Node.ELEMENT_NODE && el.matches('img, iframe') && !el.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)) {
              consider(el);
            }
            continue;
          }
          mutation.addedNodes.forEach((node) => {
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const targets =
              node.matches('img, iframe') && !node.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)
                ? [node]
                : Array.from(node.querySelectorAll ? node.querySelectorAll('img, iframe') : []).filter(
                    (el) => !el.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)
                  );
            targets.forEach(consider);
          });
        }
        if (fastPathMatches.length > 0) {
          removeAdElements(fastPathMatches);
          addAdSignals(fastPathSignals);
        }

        if (debounceTimer) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          rescanAds();
          scanCanvasGame(); // canvas-game signals on the same debounced cadence (P109)
          // Late-boot text (P91, root cause SS): a service-worker PWA rendered only a loading placeholder
          // at document_idle, so the one-shot classify saw placeholder text. The same debounced pass
          // re-extracts text and reclassifies if it changed, capped by textReclassifyAttemptsRemaining.
          if (textReclassifyAttemptsRemaining > 0) {
            const freshSegments = extractSegments();
            const freshKey = JSON.stringify(freshSegments);
            if (freshKey !== lastClassifiedSegmentsKey) {
              textReclassifyAttemptsRemaining--;
              classifySegments(freshSegments);
            }
          }
        }, 500);
      });
      if (document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src', 'alt', 'title', 'width', 'height', 'class', 'id']
        });
      }
      // Observer lifetime ~2 minutes. (P55)
      setTimeout(() => observer.disconnect(), 120000);
    }
    watchForLateAds();

    // bfcache restores do not re-run content scripts (P83, root cause QQ — "ad removal didn't work,
    // a refresh fixed it"). pageshow.persisted triggers an immediate rescan and a fresh observer
    // window.
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      rescanAds();
      scanCanvasGame(); // bfcache keeps the page, so earlier canvas-game signals stay valid: merge, don't replace
      watchForLateAds();
    });

    // SPA route changes (History API / popstate) do not re-run content scripts either (P87).
    // Detection (R118): the Navigation API's currententrychange (Chrome 102+) fires for the PAGE's
    // pushState/replaceState, traversals and fragment changes, and its events reach content scripts'
    // listeners. The P87 approach — wrapping history.pushState/replaceState here — never worked in
    // the real extension: a content script runs in an ISOLATED world, so it wrapped only its own
    // world's `history` and the page's calls bypassed it; only back/forward (popstate) was caught
    // (live: Facebook routes never rescanned). The tests missed it because they inject content.js
    // into the page's own world. Backstop: popstate, plus a 1 s location.href check for anything the
    // Navigation API misses (handleSoftNavigation() returns at once when the URL is unchanged).
    // A route change is logically a NEW page (P90, root cause RR): stale text results and
    // signals used to keep describing the first route, so a flagged badge could describe content no
    // longer on the page. Reset everything, then rescan ads and re-run the full classify.
    const SOFT_NAVIGATION_POLL_MS = 1000;
    let lastKnownHref = location.href;
    function handleSoftNavigation() {
      if (location.href === lastKnownHref) return;
      lastKnownHref = location.href;
      // Credit the OLD route's visible time before its flags are reset, then stop the stretch;
      // render() below restarts it if the new route is flagged. (P142)
      flushFlaggedVisibleMs();
      pageFlagged = false;
      flaggedVisibleSince = null;
      latestImageSignals = [];
      latestCanvasGameSignals = []; // P109: a new SPA route is a new page for this too
      latestResults = [];
      latestUntranslatableCount = 0;
      latestUncheckedCount = 0;
      // New route = new page: exposure logging. (P96)
      exposureLoggedForThisPage = false;
      // Badges closed on the old route come back on the new one.
      dismissedBadgeKinds = new Set();
      explainerOpenKind = null; // E1: an explainer describes the old route's trigger
      explainerCardOffset = 0;
      explainerCardOrder = null;
      explainerMoreOpen = false;
      explainerTriggerOpen = false;
      // Fresh late-boot reclassify budget. (P91)
      textReclassifyAttemptsRemaining = TEXT_RECLASSIFY_MAX_ATTEMPTS;
      const fresh = extractAdSignals();
      removeAdElements(fresh.elements);
      latestImageSignals = fresh.signals;
      latestCanvasGameSignals = extractCanvasGameSignals().signals; // P109
      canvasGamePoller.start(); // P117: new route, new identity/canvas — poll again
      render(); // clears any stale badge immediately, before classifySegments()'s async round trip resolves
      classifySegments(extractSegments());
      watchForLateAds();
    }
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('currententrychange', handleSoftNavigation);
    }
    window.addEventListener('popstate', handleSoftNavigation);
    setInterval(handleSoftNavigation, SOFT_NAVIGATION_POLL_MS);

    // Shared by the initial load, a new SPA route (P90) and the debounced late-boot retry (P91).
    // Several calls can be in flight, hence the stale-response guard.
    function classifySegments(newSegments) {
      const requestId = ++classifyRequestId;
      lastClassifiedSegmentsKey = JSON.stringify(newSegments);
      if (newSegments.length === 0) {
        // Nothing to classify (yet); the observer keeps watching.
        render();
        return;
      }

      chrome.runtime.sendMessage({ target: 'background', type: 'ENSURE_OFFSCREEN' }, (ack) => {
        if (chrome.runtime.lastError || !ack || !ack.ok) {
          console.warn(
            '[risk-ext] could not set up offscreen document:',
            (chrome.runtime.lastError && chrome.runtime.lastError.message) || (ack && ack.error)
          );
          return;
        }

        chrome.runtime.sendMessage(
          { target: 'offscreen', type: 'CLASSIFY_TEXT', payload: { segments: newSegments } },
          (response) => {
            if (requestId !== classifyRequestId) return; // superseded by a newer classifySegments() call — this response is stale, discard it
            if (chrome.runtime.lastError) {
              console.warn('[risk-ext] no response from offscreen:', chrome.runtime.lastError.message);
              return;
            }
            if (!response || !response.ok) {
              console.warn('[risk-ext] classification failed:', response && response.error);
              return;
            }
            console.log('[risk-ext] per-segment results:', response.results);
            latestResults = response.results;
            latestUntranslatableCount = response.untranslatableCount || 0;
            latestUncheckedCount = response.uncheckedCount || 0;
            render();
          }
        );
      });
    }

    classifySegments(segments);
  } // end runMain()
})();
