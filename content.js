// content.js — MVP shell: extract page text, ask the background worker to
// classify it, show a small debug badge with the result. No risk-scoring,
// no exposure tracking, no intervention tiers yet — this step is only
// about proving the detection pipeline works end to end on a real page.

// Zero-shot NLI scores are unreliable on short, low-information strings
// (e.g. a UI label like "Pre-Communicator" scored 0.83 on "gambling ad" —
// see improvements.txt), so segments below this word count never reach the
// classifier at all.
const MIN_SEGMENT_WORDS = 4;
// Container elements whose text is UI chrome, not page content — nav
// labels, buttons, footers — and shouldn't be classified either. TEXT
// EXTRACTION ONLY — see AD_EXCLUDED_ANCESTOR_SELECTOR below for the
// separate, more permissive selector used by ad-image detection.
const EXCLUDED_ANCESTOR_SELECTOR = 'nav, header, footer, button, aside, [role="button"]';
// P66 (root cause GG): ad-image detection used to reuse the selector
// above verbatim, silently excluding real ad placements wholesale —
// sidebar (<aside>), header, and footer ad slots, or an ad wrapped in a
// clickable <button>-like container, are all extremely common and were
// being skipped regardless of how well the pattern-matching itself
// worked. User's explicit choice: keep excluding real <nav> site
// navigation (an ad detector has no business flagging a site's own menu
// icons), but stop excluding aside/header/footer/button-wrapped content,
// since that's exactly where legitimate ad placements commonly live.
// [role="button"] folded in with the literal <button> tag it's the ARIA
// equivalent of — same "clickable wrapper" category the user was
// addressing, so no longer excluded here either.
const AD_EXCLUDED_ANCESTOR_SELECTOR = 'nav';

function isSubstantial(text) {
  return text.split(/\s+/).filter(Boolean).length >= MIN_SEGMENT_WORDS;
}

function extractSegments() {
  const parts = [];
  const title = document.title && document.title.trim();

  // Headings are short by nature, and zero-shot NLI scores on short text
  // are unreliable regardless of topic — even a blatant gambling h1 gets a
  // compressed, unreliable margin classified alone (see improvements.txt:
  // "NEUTRAL_MARGIN doesn't cleanly separate short/title-style text").
  // Rather than classify a heading by itself, pair it with the paragraph
  // that immediately follows it (in document order, skipping excluded UI
  // chrome) into one combined segment — it then gets the same clean,
  // well-separated signal the paragraph gets on its own, plus the
  // heading's own words as extra context. A heading with no immediately-
  // following paragraph (e.g. followed by another heading, or nothing)
  // still falls back to being classified alone, still word-count-gated.
  const contentEls = Array.from(document.querySelectorAll('h1, h2, h3, p')).filter(
    (el) => !el.closest(EXCLUDED_ANCESTOR_SELECTOR)
  );
  const consumed = new Set();
  // document.title suffers the exact same short-text unreliability as a
  // standalone heading (see improvements.txt P12) — instead of classifying
  // it alone, fold it into whichever unit comes first in document order
  // (a heading+paragraph pair becomes title+heading+paragraph; a lone
  // paragraph becomes title+paragraph), the same way a heading folds into
  // its following paragraph above. Chosen over the cheaper "title+heading
  // only" variant because chaining all three gives the title the most
  // grounding, which is the actual point of folding it in at all. Only the
  // very first unit gets the title prepended.
  let titleUsed = !title;
  contentEls.forEach((el, i) => {
    if (consumed.has(i)) return;
    const text = el.innerText.trim();
    if (!text) return;

    let combined = text;
    if (el.tagName !== 'P') {
      const next = contentEls[i + 1];
      if (next && next.tagName === 'P') {
        const nextText = next.innerText.trim();
        combined = nextText ? `${text} ${nextText}` : text;
        consumed.add(i + 1);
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

  // Gambling ad banners are frequently pure images with no surrounding
  // prose at all (improvements.txt P15) — alt/title text is the only
  // thing extractSegments() has ever had access to for these. Runs
  // unconditionally (not gated on sparseness like the fallback tiers
  // below): a page can have plenty of good article text AND an
  // ad-network-injected banner at the same time, and we still want the
  // banner's alt text seen. Goes through the same isSubstantial() gate
  // and the normal NLI pipeline afterward — most real ad alt/title text
  // is only 1-3 words (see the dedicated pattern-match path in
  // extractAdSignals() below, which doesn't need this gate at all).
  Array.from(document.querySelectorAll('img'))
    .filter((el) => !el.closest(EXCLUDED_ANCESTOR_SELECTOR))
    .forEach((img) => {
      const altText = (img.getAttribute('alt') || '').trim();
      const titleText = (img.getAttribute('title') || '').trim();
      const combined = [altText, titleText].filter(Boolean).join(' ');
      if (isSubstantial(combined)) parts.push(combined);
    });

  // Fallback tiers for sparse pages (h1-h3/p/title/img-alt above found
  // next to nothing) — tried in order from most to least structured:
  if (parts.length <= 1 && document.body) {
    // Leaf-text-node tier (improvements.txt P19): modern SPA UI (e.g.
    // Facebook Instant Games' lobby/wheel/login screens) renders almost
    // everything into <div>/<span> with no semantic heading or paragraph
    // tags at all, so a page like that can produce zero h1-h3/p segments
    // even though real, substantial text is sitting right in the DOM.
    // Scoped to sparse pages only (this same gate) rather than running on
    // every page — noise filtering is much harder without tag semantics
    // doing the work, so this stays a fallback of last resort, not a
    // always-on tier alongside h1-h3/p.
    extractLeafTextSegments().forEach((t) => parts.push(t));
  }
  if (parts.length <= 1 && document.body) {
    // Last resort: split body text into rough sentence-sized chunks
    // instead of sending it as one long blob. looksLikeCodeOrData() guard
    // (defined below) added alongside the leaf-text tier's own — same
    // root cause Q, and this fallback is innerText-based too.
    const bodyText = document.body.innerText || '';
    bodyText.split(/(?<=[.!?])\s+/).forEach((s) => {
      const t = s.trim();
      if (t.length > 15 && isSubstantial(t) && !looksLikeCodeOrData(t)) parts.push(t);
    });
  }
  return parts.slice(0, 20); // cap for MVP — keep per-page latency reasonable
}

// Elements that are purely inline formatting (not real structural
// children) still count as "leaf" for extractLeafTextSegments() below —
// e.g. a <div>bold <b>word</b> here</div> is one leaf of text, not a
// container to skip over.
const INLINE_FORMATTING_TAGS = new Set([
  'B', 'I', 'EM', 'STRONG', 'SPAN', 'A', 'SMALL', 'MARK', 'U', 'BR', 'CODE'
]);
// Tags that never carry real page prose, even though querySelectorAll('*')
// happily returns them and (for SCRIPT/STYLE especially, which have no
// element children) they'd otherwise look exactly like a valid "leaf" to
// isLeafTextElement() below (improvements.txt root cause Q — a real bug:
// a Next.js streaming-hydration <script>self.__next_f.push([1,"..."])
// </script> payload got pulled in as a "segment" and sent through
// translation + classification, hundreds of characters of raw
// JSON/JS-as-text, on a page whose sparse semantic markup triggered this
// fallback tier). SCRIPT/STYLE are `display: none` by default, which
// normally keeps them out of .innerText on its own — but that default can
// be overridden by a page's own CSS (a global reset, an aggressive
// utility-framework "preflight," etc.), so this doesn't rely on that
// alone; it excludes the tags outright.
const NON_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME']);
// Hard cap on how many elements a single leaf-text scan will examine.
// This tier's trigger condition (parts.length <= 1) means it's most
// likely to fire on exactly the heaviest, most element-dense SPA pages —
// the ones with the LEAST semantic markup — so without a cap this could
// walk thousands of nodes on the pages where it's most likely to run.
const LEAF_SCAN_ELEMENT_CAP = 4000;

function isLeafTextElement(el) {
  if (NON_TEXT_TAGS.has(el.tagName)) return false;
  for (const child of el.children) {
    if (NON_TEXT_TAGS.has(child.tagName)) return false;
    if (!INLINE_FORMATTING_TAGS.has(child.tagName)) return false;
  }
  return true;
}

// Second layer of defense against the same root cause Q leak: real page
// prose has a low density of code/data-structural punctuation. A leaked
// JS/JSON payload is dense with it. Catches the leak even if it somehow
// reaches a genuinely visible, real element (a debug <pre> dump, a
// mid-hydration rendering glitch) rather than only guarding against the
// NON_TEXT_TAGS case above.
function looksLikeCodeOrData(text) {
  const structuralChars = (text.match(/[{}[\]\\";]/g) || []).length;
  return structuralChars / text.length > 0.05;
}

function extractLeafTextSegments() {
  const seen = new Set();
  const parts = [];
  const all = document.body.querySelectorAll('*');
  for (let i = 0; i < all.length && i < LEAF_SCAN_ELEMENT_CAP; i++) {
    if (parts.length >= 20) break;
    const el = all[i];
    if (el.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue;
    if (!isLeafTextElement(el)) continue;
    const text = el.innerText && el.innerText.trim();
    if (!text || !isSubstantial(text) || seen.has(text)) continue;
    if (looksLikeCodeOrData(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return parts;
}

// Must match the neutral label hardcoded in offscreen.js's CANDIDATE_LABELS.
// Excluded from "top gambling label" bookkeeping below; also used, via its
// own independently-scored value (multi_label: true), as the explicit
// "did this actually beat neutral" gate — see NEUTRAL_MARGIN.
const NEUTRAL_LABEL = 'general content unrelated to gambling or casino games';
// Must match CANDIDATE_LABELS[0] in offscreen.js — used by
// extractAdSignals() below (improvements.txt P16) to label its own
// non-NLI, pattern-matched detections under the same bucket decideFlag()
// already tracks for real classifier results.
const GAMBLING_AD_LABEL = 'an advertisement or promotion for online gambling';
// Placeholder, not tuned against a real labeled test set — see
// improvements.txt. Calibrated for multi_label: true's independent
// sigmoid(entailment vs. contradiction) scores (the scale that produced
// the original 0.83/0.72 bug report), not for softmax-across-labels scores.
const FLAG_THRESHOLD = 0.75;
// A single segment scoring at least this high can flag the page on its
// own; anything below it needs corroboration (see decideFlag below).
const HIGH_CONFIDENCE_THRESHOLD = 0.85;
// A gambling label's score must beat this segment's own NEUTRAL_LABEL
// score by at least this much to qualify on model confidence ALONE
// (segmentQualifies() path (a) below). Restores, explicitly, the "must
// beat neutral" check that multi_label: false was supposed to give us for
// free via softmax — that backfired (see improvements.txt), so this does
// it directly against neutral's own independently-scored value instead.
// It's unconditional on THAT path, but see path (b): a keyword match is
// independent evidence NEUTRAL_MARGIN can't see, so it bypasses this
// entirely rather than being blocked by it (improvements.txt P8) — e.g.
// "Lucky Coins - Free Social Casino Game ... win free coins!" scored
// social: 0.881, ad: 0.868, neutral: 0.787 (margin only 0.094, below this
// threshold) despite clearing HIGH_CONFIDENCE_THRESHOLD outright and
// containing "casino" — path (a) alone rendered that "no risk detected —
// top: 88%", which is the false negative path (b) exists to close.
const NEUTRAL_MARGIN = 0.15;
// Lexical co-signal, used two ways in segmentQualifies() below: as a
// required corroborator for scores between FLAG_THRESHOLD and
// HIGH_CONFIDENCE_THRESHOLD (a high-but-not-extreme score on
// surface-level-unrelated text isn't enough by itself), and as a
// NEUTRAL_MARGIN bypass for scores that already clear FLAG_THRESHOLD (see
// NEUTRAL_MARGIN's comment and P8). "odds" and "vip rewards" were dropped
// (see improvements.txt P14a): both have common non-gambling uses (odds
// in the sense of "likelihood," VIP-rewards loyalty programs unrelated to
// gambling), and the model is prone to scoring ordinary
// promotional/feature-list copy surprisingly high on "gambling ad" by
// tone alone (root cause D) — this keyword list is the only thing
// standing between that and a false positive, so it shouldn't contain
// words that benign promotional copy can trip incidentally.
// "gambling"/"gamble" added (improvements.txt root cause R / P41): a real
// gambling-lobby page ("Spinning jars, gambling, playing cards every
// day...") wasn't flagged, and the missing word was the literal word
// "gambling" itself — unlike "odds"/"vip rewards" (P14a), neither word
// has a common non-gambling everyday use, so this doesn't reopen root
// cause D's dual-use concern.
const GAMBLING_KEYWORDS =
  /\b(bet|betting|casino|slots?|jackpot|wager|free spins?|deposit bonus|poker|roulette|blackjack|sportsbook|no deposit|gambling|gamble)\b/i;
// P13a's original "lower-confidence translation path" tracking
// (LOW_CONFIDENCE_TRANSLATION_PATHS, keyed on 'local'/'original' result
// paths) was removed along with the local fallback model itself
// (improvements.txt root cause O): offscreen.js no longer ever classifies
// a segment via a worse translator or untranslated original text — it
// either translates via the built-in API cleanly or skips the segment
// entirely and reports it in response.untranslatableCount (see main()'s
// use of it below, and offscreen.js's translateIfNeeded()). There is no
// more "classified, but with a worse translation" state to flag; there is
// only "classified normally" or "not classified at all."

// Root cause G/K/U (improvements.txt): gambling ad banners are frequently
// pure images (or iframe/div-based ad-network creatives) whose alt/title
// text is only 1-3 words ("net88 popup ads," "rikvip") — too short/brandy
// for the NLI classifier or MIN_SEGMENT_WORDS to ever have a fair shot at
// (see extractSegments()'s P15 comment). extractAdSignals() below is a
// completely separate, non-NLI detection path for exactly this case: a
// brand-name-with-digit-suffix pattern (68/88/89/99-style numbers are a
// common naming convention for Vietnamese online-betting brands
// specifically), or a "vip"/"win"/"bet" brand-name component, matched
// against alt+title+src+id+class. "win"/"bet" and the generalized 2-3
// digit suffix (P45) are a deliberately looser addition than the
// original vip/8/9-only version — "win"/"bet" are more common in
// legitimate short names than "vip" was, and a generic digit suffix
// reopens the "iphone15"/"office365" false-positive risk this pattern
// originally avoided — accepted specifically because P46 below tightens
// the required corroboration back up for exactly this hosting pattern.
const AD_BRAND_PATTERN = /\b[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})\b/i;
// P68 (root cause GG follow-up): a real reported ad's brand name lived
// entirely in its wrapping <a>'s href, glued directly onto more text
// with no separator ("uk88chinhhang.com" — "uk88" immediately followed
// by more letters, not a space or punctuation). \b treats letters AND
// digits as the same "word" character class, so AD_BRAND_PATTERN's
// TRAILING \b silently fails whenever a real brand+suffix token is
// followed directly by more word characters instead of a real boundary
// — this is very plausibly a deliberate evasion pattern (appending
// descriptive filler text right after the brand token specifically
// defeats naive \b-based matching), not a coincidence, and domain names
// are exactly where that kind of glued-on padding is easy to add. Only
// relaxed for a wrapping anchor's HOSTNAME specifically (see
// evaluateAdCandidate() below) — a hostname label is one continuous
// token by nature, unlike flowing text elsewhere in the haystack (alt
// text, class names), where dropping the trailing boundary would cause
// real false positives (e.g. "the reviews are better" matching
// "review"+"bet").
const AD_BRAND_PATTERN_HOSTNAME_PREFIX = /\b[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})/i;
// Ad-creative file/path naming conventions — independent corroboration
// for the brand pattern above, since that pattern alone is broad enough
// to false-positive on legitimate product names ("web3," "iphone15,"
// "office365"). Both are required together (see extractAdSignals())
// before a match is trusted on its own, the same two-independent-signals
// principle GAMBLING_KEYWORDS + NEUTRAL_MARGIN already use elsewhere
// (see segmentQualifies()'s P8 comment).
const AD_PATH_PATTERN = /(\/ads\/|banner|popup|-cta-\d*\.|promo)/i;
// P46 (root cause U): image-hosting/proxy CDN domains seen used to serve
// gambling-brand ad creatives specifically to dodge domain/path-based ad
// detection — real examples all used lh3.googleusercontent.com (a
// generic Google Photos/Blogger image-proxy domain, NOT an ad network;
// legitimately used constantly for benign embeds) with no file extension
// at all, just a `=sNNN` size parameter, which defeated both
// AD_PATH_PATTERN and the old mandatory-extension dimension check (P17)
// at once. Deliberately a short, evidence-based list, not a general "any
// image CDN is suspicious" rule — only ever used as corroboration
// alongside AD_BRAND_PATTERN (see extractAdSignals()), never alone.
// P51 (root cause X): was a Set containing only the literal string
// 'lh3.googleusercontent.com' — missed a real reported ad served from
// lh6.googleusercontent.com. Google shards this image-proxy CDN across
// several numbered subdomains (lh1-lh6+), so match the whole family via
// regex instead of hardcoding one instance of it.
const SUSPICIOUS_IMAGE_CDN_HOST_PATTERN = /^lh\d+\.googleusercontent\.com$/i;
function hasSuspiciousImageCdnHost(src) {
  try {
    return SUSPICIOUS_IMAGE_CDN_HOST_PATTERN.test(new URL(src, location.href).hostname);
  } catch {
    return false;
  }
}
// Generic, non-gambling-specific ad-network vocabulary (improvements.txt
// P29/root cause K) — much broader/more standardized than the two
// gambling-specific patterns above, but for exactly that reason must
// NEVER be enough to flag gambling on its own (most ads aren't gambling
// ads; flagging on ad-density alone would flag every ad-supported site
// regardless of content). Used only as corroboration in extractAdSignals()
// below, filling the same "never alone" role AD_MATCH_CONFIDENCE's
// dimension check already had (P17) — and for visibility into how many
// ad slots a page actually has, independent of whether any qualify.
const GENERIC_AD_MARKERS =
  /(adsbygoogle|doubleclick\.net|googlesyndication\.com|taboola\.com|outbrain\.com|adnxs\.com|criteo\.com|\bad-?container\b|\bad-?slot\b|\bsponsored\b)/i;
// Hard cap on how many <div>/<ins> elements extractAdSignals() will
// class/id-test against GENERIC_AD_MARKERS — unlike <img>/<iframe> (which
// are the actual detection targets and naturally bounded in count),
// div/ins are scanned only to find ad-slot CONTAINERS among what could be
// thousands of ordinary divs on a complex page.
const AD_SLOT_SCAN_ELEMENT_CAP = 3000;
// Confidence assigned to a qualifying ad match — not a model score
// (there's no NLI involved in this path at all), just a fixed value
// comfortably above HIGH_CONFIDENCE_THRESHOLD so decideFlag()'s existing
// "one high-confidence hit is enough to flag alone" rule applies to it
// the same way it does to a real classifier result.
const AD_MATCH_CONFIDENCE = 0.9;

// Weak, corroborating-only signal (improvements.txt P17): standard IAB
// ad-banner pixel shapes (wide-and-short banners, or roughly-square
// promo/popup creatives). Too weak alone — ordinary site images
// legitimately use these shapes too — so this can only ever substitute
// for ONE of AD_BRAND_PATTERN / AD_PATH_PATTERN in extractAdSignals()
// below, never stand in for both. Works for <iframe> too (ad iframes
// commonly carry literal width/height attributes, e.g. width="300"
// height="250"), not just <img>. The .gif/.webp extension check (P47,
// root cause U) is now a bonus signal, not a hard requirement — real
// examples served via a CDN proxy (see SUSPICIOUS_IMAGE_CDN_HOST_PATTERN above)
// carry banner-shaped width/height attributes but no file extension at
// all (a `=sNNN` size parameter instead), which made this check
// impossible to ever pass for that whole hosting pattern.
function looksLikeAdBannerCreative(el) {
  // P50 (root cause X): Number() requires the WHOLE string to be numeric,
  // so a real reported ad with width="300px" height="250px" returned NaN
  // and silently failed this check. parseInt() stops at the first
  // non-digit character, so both plain "300" and "300px" parse correctly.
  const w = parseInt(el.getAttribute('width'), 10);
  const h = parseInt(el.getAttribute('height'), 10);
  if (!w || !h) return false;
  const ratio = w / h;
  const isWideBanner = ratio >= 3; // e.g. 728x90, 468x60, 320x50
  const isSquarePromo = ratio >= 0.8 && ratio <= 1.25 && w >= 150 && w <= 500; // e.g. 300x250, 400x400
  return isWideBanner || isSquarePromo;
}

// improvements.txt P28: many ad networks (Google AdSense/DoubleClick,
// Taboola, Outbrain, most programmatic exchanges) render the actual
// creative inside a cross-origin <iframe> this script can never see the
// CONTENTS of — but the iframe's own src (domain/path) and its wrapping
// container (often <div>/<ins class="adsbygoogle">) are still visible in
// the parent DOM. extractAdSignals() below scans <img>/<iframe> directly
// (naturally bounded in count) plus any <div>/<ins> that already looks
// like an ad slot by class/id (bounded by AD_SLOT_SCAN_ELEMENT_CAP).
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

// P48 (root cause V): the user's own idea — "spot one gambling ad, treat
// the rest of the ads in the page as gambling ads too... normal websites
// won't have a single gambling ad in the first place." Scoped to "the
// whole container," per the user's explicit choice over a stricter
// same-immediate-parent scope: for each candidate element, walk up its
// ancestors looking for the nearest one whose subtree also contains
// ANOTHER candidate element — that shared ancestor is treated as the ad
// block's container. Capped at CONTAINER_SEARCH_MAX_DEPTH so this can't
// degrade into "the whole page is one container" on deeply-nested
// markup, which would make a single false match cascade far too broadly.
// P53 (root cause Y): a real false positive — two unrelated anime movie
// poster images got swept in and deleted — traced to this walking far
// enough up the DOM to land on a shared ancestor (e.g. a whole content
// grid or page section) that happened to also contain a real ad
// elsewhere in the same section. Reduced from 6 to 3: still enough to
// find an immediate ad-block wrapper, but no longer able to reach all
// the way up to a container broad enough to hold unrelated content too.
const CONTAINER_SEARCH_MAX_DEPTH = 3;
// P52 (root cause Y): complementary to the depth cut above — even a
// close-in container can still hold a large number of unrelated
// candidates (a dense content grid, say). If a candidate container has
// more total candidate elements than a real ad block plausibly would,
// treat it as "too big to be one ad block" and skip cluster inference
// for it entirely, rather than sweeping every candidate under it in.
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

// P69 (root cause HH): a real reported example wraps its ad creative in
// a dedicated full-viewport popup overlay (inline
// position:fixed;width:100vw;height:100vh, a dimmed backdrop, its own ×
// close button) — deleting just the <img>/<a> creative inside leaves
// this overlay sitting empty but still fully blocking the page (dimmed
// backdrop, trapping clicks), since the overlay itself never carried any
// ad SIGNAL of its own to qualify on its own merits. Deliberately narrow:
// only this SPECIFIC combination (fixed positioning AND both dimensions
// pinned to the full viewport) counts, checked via the element's OWN
// inline style only (not getComputedStyle, which could also pick up
// page-wide CSS for unrelated reasons) — legitimate page content
// essentially never needs a fixed element covering the ENTIRE viewport
// at once, unlike weaker signals (a high z-index alone, or "modal"/
// "popup" in a class name) that could too easily match real site UI.
// Residual risk, explicitly accepted rather than solved: a
// false-positive-qualifying ad signal that happens to sit inside a
// LEGITIMATE full-viewport overlay (a cookie-consent banner, an age
// gate, a real lightbox) would now take that whole overlay with it,
// not just the miscategorized element — a larger blast radius than
// before, though bounded by how rare this exact style combination is on
// genuine site UI, and by the ad qualification logic upstream already
// requiring independent corroborating signals in the first place.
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

// improvements.txt P49 (root cause W): qualifying ad elements are deleted
// outright (the user's explicit choice over a placeholder) — this is the
// ONLY DOM-mutating behavior in the whole extension; every other
// detection path only reports (badge/console), never touches page
// content. Scoped strictly to elements extractAdSignals() itself
// identified (direct pattern matches and P48 cluster-inferred siblings)
// — text-flagged segments from the NLI classifier are never touched.
function removeAdElements(elements) {
  const removed = [];
  for (const el of elements) {
    if (!el.isConnected) continue;
    // P69: remove the enclosing full-viewport overlay INSTEAD of just
    // the inner element when one is found — a single .remove() on the
    // overlay already takes the original element with it (it's a
    // descendant), so there's no separate removal step needed for el
    // itself. If two qualifying elements share the same overlay, the
    // second one's `el.isConnected` check above already returns false
    // by the time this loop reaches it (the first iteration's
    // target.remove() disconnects the whole subtree), so it's skipped
    // without any duplicate-removal bookkeeping needed.
    const overlay = findEnclosingOverlay(el);
    const target = overlay || el;
    if (overlay) {
      removed.push(`<${target.tagName.toLowerCase()}> (full-viewport overlay wrapping a removed ad) id="${(target.id || '').trim()}"`);
    } else {
      removed.push(`<${el.tagName.toLowerCase()}> alt="${(el.getAttribute('alt') || '').trim()}" src="${(el.getAttribute('src') || '').slice(0, 80)}"`);
    }
    target.remove();
  }
  // Destructive action — always log what was actually removed, not just
  // that ad scanning happened, so a user who has the console open can
  // see exactly what disappeared and why (extractAdSignals()'s own log
  // shows counts/candidates; this shows the specific elements deleted).
  if (removed.length > 0) {
    console.log(`[risk-ext] removed ${removed.length} gambling ad element(s):`, removed);
  }
}

// P57 (root cause BB): factored out of extractAdSignals() so
// watchForLateAds()'s synchronous fast path (see main(), below) can
// apply the SAME direct-match qualification logic to a single
// freshly-inserted element without duplicating it — keeps both call
// sites in sync instead of risking drift between two copies.
function evaluateAdCandidate(el) {
  const alt = (el.getAttribute('alt') || '').trim();
  const title = (el.getAttribute('title') || '').trim();
  const src = el.getAttribute('src') || '';
  const idAndClass = `${el.id || ''} ${el.getAttribute('class') || ''}`;
  // P68 (root cause GG follow-up): a real reported ad wraps a
  // brand-less <img> (generic CDN src, generic "ads-banner" class, no
  // alt text) in an <a href="https://uk88chinhhang.com/...-popup">  —
  // the brand name ("uk88") and an ad-path marker ("popup") both live on
  // the WRAPPING LINK's href, not anywhere on the image itself. Folding
  // the nearest ancestor <a>'s href/id/class into the same haystack
  // means a signal sitting on the link is seen just as well as one
  // sitting on the image — el.closest('a') includes el itself, so this
  // is a no-op (empty string) when there's no wrapping anchor at all.
  const wrappingAnchor = el.closest('a');
  const anchorHref = wrappingAnchor ? wrappingAnchor.getAttribute('href') || '' : '';
  const anchorIdAndClass = wrappingAnchor
    ? `${wrappingAnchor.id || ''} ${wrappingAnchor.getAttribute('class') || ''}`
    : '';
  const haystack = `${alt} ${title} ${src} ${idAndClass} ${anchorHref} ${anchorIdAndClass}`;

  // P68: the plain haystack test above still requires a trailing \b, so
  // a brand name glued directly onto more hostname text ("uk88chinhhang.com")
  // wouldn't match through the haystack alone — check the anchor's
  // HOSTNAME specifically with that trailing boundary relaxed (see
  // AD_BRAND_PATTERN_HOSTNAME_PREFIX's own comment for why only here).
  let anchorHostnameBrandMatch = false;
  if (wrappingAnchor && anchorHref) {
    try {
      anchorHostnameBrandMatch = AD_BRAND_PATTERN_HOSTNAME_PREFIX.test(new URL(anchorHref, location.href).hostname);
    } catch {
      anchorHostnameBrandMatch = false;
    }
  }

  const brandMatch = AD_BRAND_PATTERN.test(haystack) || anchorHostnameBrandMatch;
  const pathMatch = AD_PATH_PATTERN.test(haystack);
  const genericMatch = GENERIC_AD_MARKERS.test(haystack);
  const dimensionMatch = brandMatch || pathMatch ? looksLikeAdBannerCreative(el) : false;
  const cdnMatch = brandMatch && src ? hasSuspiciousImageCdnHost(src) : false;

  // P29/P46: the generic ad-network signal and the suspicious-CDN
  // signal can both corroborate — same "never alone" role P17's
  // dimension heuristic already has — but neither can flag on its own.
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
          label: GAMBLING_AD_LABEL,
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
    // P56 (root cause AA): this used to `break` after 10 direct matches
    // — a real bug, not a deliberate cap. A `break` here doesn't just
    // limit how many signals get logged/displayed, it stops scanning
    // `candidates` entirely, so any real ad appearing later in DOM
    // order on an ad-heavy page was silently never added to
    // directMatches, never removed, and never even considered as a P48
    // cluster-inference seed. Uncapped now, matching the same
    // "every member should be accounted for" philosophy P48's own
    // expansion below already uses — the per-candidate check itself is
    // cheap, and `candidates` is already implicitly bounded elsewhere
    // (img/iframe count is naturally bounded; the div/ins portion is
    // capped at AD_SLOT_SCAN_ELEMENT_CAP).
    directMatches.push(el);
    signals.push(signal);
  }

  // P48: expand from direct matches to their whole ad-block container —
  // not capped at 10 like direct matches above, since once a block is
  // confirmed gambling-related, every member should be accounted for
  // (and removed — see removeAdElements()), not just the first few found.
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
        label: GAMBLING_AD_LABEL,
        sequence: `<${candidate.tagName.toLowerCase()}> inferred sibling of a qualifying ad in the same container`,
        element: candidate
      });
    }
  }

  // P27: this path was previously completely silent, in either outcome —
  // log to the SAME console content.js already writes response.results
  // to, so "found nothing at all" and "found ad slots, none gambling-
  // branded" are distinguishable from here instead of looking identical.
  if (signals.length > 0 || genericAdSlotCount > 0) {
    console.log(
      `[risk-ext] ad scan: ${candidates.length} candidate element(s), ${genericAdSlotCount} looked like a generic ad slot, ` +
        `${directMatches.length} direct match(es), ${inferredCount.value} inferred via shared container (P48)`,
      signals
    );
  }

  return { signals, elements: Array.from(qualifyingElements) };
}

function aggregate(results) {
  // results: one {sequence, labels, scores} per segment. Take the MAX
  // score per label across all segments — one strongly-worded gambling
  // sentence should count on its own, even buried in an otherwise
  // unrelated page, rather than being averaged down by everything else.
  // Also records that same segment's own neutralScore (improvements.txt
  // P35) — not for flag/no-flag decisions (that's decideFlag()'s job
  // entirely), just so renderBadge() can tell a clean "no risk detected"
  // apart from a borderline one when nothing flagged.
  const best = {};
  for (const r of results) {
    if (!r) continue;
    const neutralScore = neutralScoreOf(r);
    r.labels.forEach((label, i) => {
      if (label === NEUTRAL_LABEL) return;
      const score = r.scores[i];
      if (!best[label] || score > best[label].score) {
        best[label] = { score, sequence: r.sequence, neutralScore };
      }
    });
  }
  return best;
}

function neutralScoreOf(result) {
  const i = result.labels.indexOf(NEUTRAL_LABEL);
  return i === -1 ? 0 : result.scores[i];
}

// Two independent paths to qualify (improvements.txt P8), not one gate
// with an OR tacked on the end — NEUTRAL_MARGIN applies to path (a) only:
//   (a) score >= HIGH_CONFIDENCE_THRESHOLD AND clears NEUTRAL_MARGIN over
//       this segment's own neutral score — pure model confidence, for
//       text with no keyword hit to corroborate it.
//   (b) GAMBLING_KEYWORDS matches — lexical corroboration the compressed
//       NLI margin can't supply for short/high-neutral text, so this path
//       does NOT require clearing NEUTRAL_MARGIN. (Only reachable once
//       score > FLAG_THRESHOLD, enforced by the guard clause below.)
function segmentQualifies(score, sequence, neutralScore) {
  if (score <= FLAG_THRESHOLD) return false;
  if (score >= HIGH_CONFIDENCE_THRESHOLD && score - neutralScore >= NEUTRAL_MARGIN) return true;
  return GAMBLING_KEYWORDS.test(sequence);
}

// Don't let one noisy segment decide the whole page: the page is only
// flagged if at least two qualifying segments agree, unless a single
// segment is confident enough on its own (>= HIGH_CONFIDENCE_THRESHOLD).
// "Agree" is now checked ACROSS both gambling labels combined, not
// per-label (improvements.txt root cause R / P41) — root cause C already
// established the ad-vs-social-casino distinction itself isn't reliable
// (the two labels swap which one's on top on the same real gambling
// content), so requiring 2 qualifying hits for the SAME specific label
// was too strict: a real gambling-lobby page reported by the user had one
// segment qualify as "ad" (score 0.816, keyword "gambling") and another
// qualify as "social casino" (score 0.819, keyword "jackpot") — clearly
// the same gambling promotion, but under the old per-label counting,
// neither label individually reached 2 corroborating segments or solo
// confidence, so the page went unflagged. The specific label displayed is
// still whichever one had the single highest qualifying score, per P11's
// "don't trust the specific label beyond 'is this gambling-related'"
// guidance — corroboration counting is generic-gambling now, the display
// choice isn't. imageSignals (improvements.txt P16/P17) are non-NLI
// corroborators from extractAdSignals() — merged into the same combined
// pool so a pattern-matched ad image counts exactly like a real
// classifier result (including being able to solo-flag, since
// AD_MATCH_CONFIDENCE is set above HIGH_CONFIDENCE_THRESHOLD).
function decideFlag(results, imageSignals = []) {
  const qualifying = [];
  for (const r of results) {
    if (!r) continue;
    const neutralScore = neutralScoreOf(r);
    r.labels.forEach((label, i) => {
      if (label === NEUTRAL_LABEL) return;
      const score = r.scores[i];
      if (!segmentQualifies(score, r.sequence, neutralScore)) return;
      qualifying.push({ label, score, sequence: r.sequence, source: 'text' });
    });
  }
  for (const sig of imageSignals) {
    qualifying.push({ label: sig.label, score: AD_MATCH_CONFIDENCE, sequence: sig.sequence, source: 'ad' });
  }

  const hasSoloConfidence = qualifying.some((s) => s.score >= HIGH_CONFIDENCE_THRESHOLD);
  if (qualifying.length < 2 && !hasSoloConfidence) return null;

  const top = qualifying.reduce((a, b) => (b.score > a.score ? b : a));
  // improvements.txt root cause DD / P59: the user's own observation —
  // gambling operator sites rarely advertise a DIFFERENT gambling brand
  // on their own pages — is a reason to tell "this page HOSTS gambling-
  // related ads" apart from "this page IS gambling content" in the
  // badge, rather than the stronger (and riskier) idea of skipping text
  // classification outright. A flag built ENTIRELY from ad-image
  // signals, with zero corroborating text evidence, is exactly the case
  // where the page itself is more likely to just be an ad-supported
  // third party than the gambling site being advertised.
  const hasTextEvidence = qualifying.some((q) => q.source === 'text');
  return { ...top, adOnly: !hasTextEvidence };
}

function renderBadge(best, flag, pooledCount, untranslatableCount) {
  const existing = document.getElementById('__risk_ext_badge');
  if (existing) existing.remove();

  const isFlagged = !!flag;

  let topLabel = null;
  let topScore = -1;
  let topNeutralScore = 0;
  if (best) {
    for (const [label, info] of Object.entries(best)) {
      if (info.score > topScore) {
        topScore = info.score;
        topLabel = label;
        topNeutralScore = info.neutralScore || 0;
      }
    }
  }
  // aggregate()'s output (best) is derived only from NLI results, so a
  // page with an ad-image-only flag (improvements.txt P16) and zero
  // qualifying text segments would have an empty best here despite a
  // real flag — bail out only when there's truly nothing to show either
  // way, not just because best is empty.
  if (!isFlagged && topLabel === null) return;

  const displayLabel = isFlagged ? flag.label : topLabel;
  const displayScore = isFlagged ? flag.score : topScore;
  // improvements.txt P35: a "no risk detected" reading has, until now,
  // looked identical whether the top score cleanly lost to neutral or
  // barely lost by the same margin that would have blocked a flag via
  // NEUTRAL_MARGIN (e.g. root cause M's anime-synopsis examples, where
  // "ad" edged out neutral by under a point). Reuses NEUTRAL_MARGIN
  // itself \u2014 the same bar segmentQualifies() already holds real flags to
  // \u2014 purely for this display distinction, not for any flag/no-flag logic.
  const isBorderline = !isFlagged && topLabel !== null && topScore - topNeutralScore < NEUTRAL_MARGIN;

  const badge = document.createElement('div');
  badge.id = '__risk_ext_badge';
  badge.textContent = isFlagged
    ? flag.adOnly
      ? `\u26A0\uFE0F gambling-related ad detected \u2014 this page itself may not be a gambling site \u2014 ${(displayScore * 100).toFixed(0)}%`
      : `\u26A0\uFE0F ${displayLabel} \u2014 ${(displayScore * 100).toFixed(0)}%`
    : isBorderline
    ? `\u26A0\uFE0F borderline \u2014 top: ${(displayScore * 100).toFixed(0)}% (${displayLabel}, low confidence)`
    : `\u2713 no risk detected \u2014 top: ${(displayScore * 100).toFixed(0)}%`;
  // improvements.txt root cause O: segments that needed translation but
  // couldn't get it (built-in API not present, or its model isn't
  // downloaded yet \u2014 offscreen.js's local-model fallback was removed) are
  // skipped rather than classified badly, so this reading may be
  // incomplete rather than merely lower-confidence \u2014 a stronger caveat
  // than P13a's old one, which this replaces. The toolbar icon itself
  // also lights up for this (background.js), so the notification isn't
  // only visible on pages that happen to render a badge at all.
  if (untranslatableCount > 0) {
    badge.textContent += ` (${untranslatableCount} segment${
      untranslatableCount > 1 ? 's' : ''
    } need on-device translation to check — click the toolbar icon to enable)`;
  }
  // improvements.txt P31: a result built on a pooled franken-segment
  // (several short, otherwise-unrelated page fragments concatenated only
  // to clear the length floor — see offscreen.js's poolShortSegments())
  // shouldn't read identically to one built on a single coherent block of
  // real text, the same reasoning translationPath's caveat above already
  // follows for a different kind of composite uncertainty.
  if (pooledCount > 0) {
    badge.textContent += ` (${pooledCount} segment${
      pooledCount > 1 ? 's' : ''
    } combined from multiple short page fragments)`;
  }

  Object.assign(badge.style, {
    position: 'fixed',
    bottom: '12px',
    right: '12px',
    zIndex: 2147483647,
    background: isFlagged ? '#fee2e2' : isBorderline ? '#fef3c7' : '#dcfce7',
    color: isFlagged ? '#991b1b' : isBorderline ? '#92400e' : '#166534',
    border: `1px solid ${isFlagged ? '#fca5a5' : isBorderline ? '#fcd34d' : '#86efac'}`,
    borderRadius: '8px',
    padding: '6px 10px',
    fontSize: '12px',
    fontFamily: 'system-ui, sans-serif',
    boxShadow: '0 2px 8px rgba(0,0,0,0.15)'
  });
  document.body.appendChild(badge);
}

(function main() {
  const segments = extractSegments();

  // Mutable state re-render() below closes over — updated both by the
  // one-time classify round trip and by the ad-signal rescans further
  // down (improvements.txt root cause N).
  const initialAds = extractAdSignals();
  let latestImageSignals = initialAds.signals;
  let latestResults = [];
  let latestUntranslatableCount = 0;
  removeAdElements(initialAds.elements); // P49 — see removeAdElements()'s own comment

  function render() {
    const pooledCount = latestResults.filter((r) => r && r.pooled).length;
    renderBadge(
      aggregate(latestResults),
      decideFlag(latestResults, latestImageSignals),
      pooledCount,
      latestUntranslatableCount
    );
  }

  // Root cause N / P37 (improvements.txt), from a user bug report: the ad
  // detector "only worked once" — flagged a genuinely ad-filled page the
  // first time, then found nothing on a refresh of the SAME page, then
  // nothing on a different ad-filled site either. extractAdSignals() is
  // pure/deterministic (no randomness), so the same page producing
  // different results on a refresh pointed at a TIMING race instead: many
  // ad networks inject their <img>/<iframe> creative well after the page
  // finishes loading (real examples collected for this project used
  // loading="lazy"), so a single one-shot scan at document_idle can miss
  // ads that haven't been injected into the DOM yet — non-deterministic
  // run to run depending on network/cache timing. A MutationObserver
  // re-checks ad signals ONLY (cheap/synchronous, no NLI/translation)
  // whenever the DOM changes, debounced, instead of scanning exactly
  // once. Self-limiting: disconnects after 15s, since lazy ad networks
  // typically finish well before then and this isn't meant to be a
  // live-monitoring feature running for a page's entire lifetime.
  // Late-discovered ads are removed too (P49), not just reported — the
  // user explicitly confirmed this should apply retroactively.
  //
  // P54 (root cause Z): a real bug report — some ads (e.g. adcenter.cx
  // banners) reappeared immediately after being deleted. Root cause:
  // removeAdElements() used to be called ONLY inside the
  // "signal count increased" branch below, but that count is checked
  // against a running total (latestImageSignals.length) — if a site
  // removes N ads and reinserts N replacement ads, the count never goes
  // up, so the branch (and the removal call inside it) never re-fires,
  // even though the freshly-reinserted elements themselves were never
  // removed. Fix: call removeAdElements() unconditionally on every
  // debounced rescan — it's idempotent (skips already-disconnected
  // elements, see its own comment), so calling it every pass is safe.
  // The count comparison is kept, but now only gates the badge
  // re-render, which is a cheaper/cosmetic decision than removal.
  (function watchForLateAds() {
    let debounceTimer = null;
    const observer = new MutationObserver((mutations) => {
      // P57 (root cause BB): a fast path, checked synchronously on
      // EVERY mutation batch (not just once per 500ms debounce window
      // below) — a real user report found a freshly-inserted ad (a
      // Next.js Image component, mounted by client-side hydration after
      // the initial scan) visibly "persisting" for up to the 500ms
      // debounce window before being removed. Only handles DIRECT
      // signal matches on newly-added <img>/<iframe> elements (cheap:
      // just the added nodes, not a full-document rescan) — P48 cluster
      // inference still needs the complete candidate list and stays on
      // the slower debounced rescan below.
      //
      // P60 (root cause FF): a follow-up report on the SAME cm88 catfish
      // banner — it now injects almost as fast as every other ad (<1s
      // slower) but still took 17-20s to actually be removed, a huge gap
      // inconsistent with either the fast path above or the 500ms
      // debounced rescan below. The observer below only ever watched
      // `childList` (nodes being added/removed) — if this element is
      // inserted early as a bare placeholder and only gets its
      // identifying attributes (alt/src) populated moments later by a
      // lazy-load script, without any OTHER node being added/removed
      // anywhere on the page in between, NEITHER the fast path NOR the
      // debounced rescan would ever re-fire — the element would sit
      // there, already unqualifying at insertion time, until some
      // unrelated childList mutation elsewhere on the page happened to
      // restart the cycle. Now also watching `attributes` (scoped to the
      // handful that actually matter for qualification) so an existing
      // element becoming identifiable AFTER insertion is caught directly,
      // not by coincidence.
      const fastPathMatches = [];
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          const el = mutation.target;
          if (
            el.nodeType === Node.ELEMENT_NODE &&
            el.matches('img, iframe') &&
            !el.closest(AD_EXCLUDED_ANCESTOR_SELECTOR) &&
            evaluateAdCandidate(el).qualifies
          ) {
            fastPathMatches.push(el);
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
          for (const el of targets) {
            if (evaluateAdCandidate(el).qualifies) fastPathMatches.push(el);
          }
        });
      }
      if (fastPathMatches.length > 0) removeAdElements(fastPathMatches);

      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        const fresh = extractAdSignals();
        removeAdElements(fresh.elements);
        if (fresh.signals.length > latestImageSignals.length) {
          latestImageSignals = fresh.signals;
          render();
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
    // P55 (root cause Z): 15s was long enough for one-time lazy-load
    // injection (the original problem this observer solved) but too
    // short to keep up with a site that actively re-inserts removed ads
    // — a different, longer-running problem. Extended to ~2 minutes as
    // reasonable hardening; this does NOT fully solve indefinite
    // re-injection (a site retrying forever would still eventually
    // outlast this), just outlasts realistic real-world cases.
    setTimeout(() => observer.disconnect(), 120000);
  })();

  if (segments.length === 0) {
    // Nothing worth sending to the classifier (yet — the observer above
    // is still watching for late ad injections even in this branch).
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
      { target: 'offscreen', type: 'CLASSIFY_TEXT', payload: { segments } },
      (response) => {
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
        render();
      }
    );
  });
})();
