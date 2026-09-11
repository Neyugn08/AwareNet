// content.js — MVP shell: extract page text, ask the background worker to
// classify it, show a small debug badge with the result. No risk-scoring
// or intervention tiers yet. A lightweight, NO-SCORING per-origin/per-day
// exposure LOG (P96) and a per-origin dismiss action (P97) were added
// 2026-09-11 — see EXPOSURE_LOG_STORAGE_KEY/WHITELIST_STORAGE_KEY below
// and improvements.txt root cause WW; every page is still judged in
// isolation, nothing here is a validated risk score.

// Zero-shot NLI scores are unreliable on short, low-information strings
// (e.g. a UI label like "Pre-Communicator" scored 0.83 on "gambling ad" —
// see improvements.txt), so segments below this word count never reach the
// classifier at all.
const MIN_SEGMENT_WORDS = 4;
// P91 (root cause SS): some sites (service-worker-backed PWAs especially)
// render an initial loading-placeholder shell and only mount their real
// content well after `document_idle`/`load` — a real reported example
// went from 0 to 4 root children ~536ms after `load`. main()'s one-shot
// classify() call can catch nothing but the placeholder text ("chikari
// didn't finish loading.") if it runs before that. watchForLateAds()'s
// existing debounced rescan (already running for ad signals) also
// re-extracts TEXT segments and reclassifies whenever they've changed
// since the last classify attempt — capped at this many retries per
// page/route so a page with continuously-changing text (a live ticker, a
// countdown) can't turn this into an unbounded reclassify-every-500ms
// loop for the observer's whole ~2-minute lifetime; late-boot content
// realistically stabilizes within the first few retries.
const TEXT_RECLASSIFY_MAX_ATTEMPTS = 5;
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
// P76: also excludes anything under an overlay hideOverlayElement() has
// already hidden (marked via [data-risk-ext-hidden]) — since P76 hides
// rather than deletes, a hidden overlay's contents would otherwise keep
// re-qualifying as "found" on every subsequent scan (they're still
// `.isConnected`, just invisible), spamming the console with repeat
// "removed" log lines and redoing the same hide() call forever for up to
// the 2-minute observer lifetime, for something already handled.
const AD_EXCLUDED_ANCESTOR_SELECTOR = 'nav, [data-risk-ext-hidden]';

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
// non-NLI, pattern-matched detections shown via decideAdFlag() (P73).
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

// ---------- exposure log (P96) & per-origin dismiss (P97) ----------
// Both new, both 2026-09-11 — see improvements.txt root cause WW. Content
// scripts have direct chrome.storage.local access (the "storage"
// permission is already declared in manifest.json for uiLanguage/
// translation-pending bookkeeping), so these don't need to relay through
// background.js the way offscreen.js's storage writes do (offscreen
// documents specifically lack that API — see offscreen.js's own comment).

// P96: a lightweight, NO-SCORING exposure log — per-origin, per-day counts
// of pages flagged and ads removed. Deliberately not a "risk score": root
// causes F/TT already establish there's no validated model to score
// against yet, so this only ever counts what already happened, same as a
// browser history entry. popup.js reads this to show the user something
// close to actual "awareness" over time, which this extension otherwise
// never persists (every page judged in isolation — see this file's
// top-of-file comment).
const EXPOSURE_LOG_STORAGE_KEY = 'exposureLog'; // must match popup.js's constant of the same name
// Accepted, unvalidated placeholder (same convention as this file's other
// thresholds) — just keeps chrome.storage.local from growing unbounded
// over a long-lived install; not derived from the extension's actual
// storage quota.
const EXPOSURE_LOG_RETENTION_DAYS = 30;

function todayDateKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
}

// Best-effort, not a ledger: concurrent tabs open on the same origin can
// race this read-then-write (chrome.storage.local has no atomic
// increment), so a rare undercount is an accepted trade-off for staying a
// simple counter rather than building real cross-tab synchronization for
// a feature that's explicitly not meant to be precise (see P96's comment
// above). Prunes entries older than EXPOSURE_LOG_RETENTION_DAYS for
// whichever origin is written, each time it's written.
function recordExposure(kind, count) {
  if (!count) return;
  const hostname = location.hostname;
  if (!hostname) return;
  chrome.storage.local.get(EXPOSURE_LOG_STORAGE_KEY, (result) => {
    const log = (result && result[EXPOSURE_LOG_STORAGE_KEY]) || {};
    const originLog = { ...(log[hostname] || {}) };
    const cutoff = Date.now() - EXPOSURE_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const dateKey of Object.keys(originLog)) {
      if (new Date(`${dateKey}T00:00:00Z`).getTime() < cutoff) delete originLog[dateKey];
    }
    const today = todayDateKey();
    const todayCounts = { ...(originLog[today] || { flagged: 0, adsRemoved: 0 }) };
    todayCounts[kind] = (todayCounts[kind] || 0) + count;
    originLog[today] = todayCounts;
    chrome.storage.local.set({ [EXPOSURE_LOG_STORAGE_KEY]: { ...log, [hostname]: originLog } });
  });
}

// P97: a per-origin dismiss/whitelist action reachable from the badge
// itself (renderBadges() below) — the first user-facing recourse for a
// false positive (e.g. root cause Y's movie-poster-grid case, an AD-
// detection false positive, or a future root-cause-TT text one). A
// dismissed origin is checked at the very top of main(), BEFORE runMain()
// (below) is even called — and skips EVERYTHING (ad scanning/removal AND text
// classification), not just the text badge: the motivating case (root
// cause Y) was specifically an AD-removal false positive, so suppressing
// only the text path would not have actually fixed it. Deliberately no
// "are you sure" confirmation and no auto-expiry — the smallest possible
// settings surface (per improvements.txt P97), with undo handled entirely
// in popup.html's "Dismissed sites" list instead of anything more here.
// Already-removed elements from BEFORE a dismiss click stay removed
// (P49's deletion is irreversible, unchanged) — dismissing only prevents
// FUTURE action, starting with this tab's next load.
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
// Same rationale as AD_SLOT_SCAN_ELEMENT_CAP, applied to
// findBareOverlayAdAnchors()' full-document <a href> scan (P74) — bounds
// worst-case cost on a link-heavy page.
const BARE_ANCHOR_SCAN_ELEMENT_CAP = 3000;
// Confidence assigned to a qualifying ad match — not a model score
// (there's no NLI involved in this path at all), just a fixed value
// comfortably above HIGH_CONFIDENCE_THRESHOLD so a single ad signal
// already qualifies decideAdFlag() (P73) on its own, same as a real
// high-confidence classifier result would for decideTextFlag().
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

// P74 (root cause LL): a real reported popup used Tailwind utility
// CLASSES (`fixed inset-0`) for its full-viewport backdrop, not inline
// style — invisible to looksLikeFullViewportOverlay() above, which reads
// inline style ONLY (deliberately, per its own comment: that check walks
// up from an ALREADY-qualifying ad element with no other corroboration,
// so it avoids getComputedStyle to limit false positives from unrelated
// page-wide CSS). findBareOverlayAdAnchors() below is different: it only
// ever reaches this point via an anchor that ALREADY independently
// qualifies on its own href/rel signals, so accepting a computed-style
// match here carries much less false-positive risk.
//
// P75 (root cause LL follow-up): the FIRST version of this check used
// ONLY getBoundingClientRect() — a real follow-up report showed the same
// popup's overlay STILL wasn't removed, with the log confirming its
// bare <a> WAS found and deleted, but with no "full-viewport overlay"
// wording — findEnclosingOverlayLoose() had returned null. Root cause:
// getBoundingClientRect() reports the element's CURRENT PAINTED/
// TRANSFORMED bounds, not its layout box — a popup shown via a CSS
// enter transition (opacity/scale, extremely common for these) can be
// scanned mid-animation, when its rendered size is genuinely smaller
// than the viewport even though `inset:0` already pins its LAYOUT box
// to the full viewport. Fixed by checking computed top/right/bottom/left
// (all resolving to 0, i.e. `inset: 0`) FIRST — a transform/scale
// transition does not change these box-model values at all, only how
// the box is painted — falling back to explicit 100vw/100% width/height,
// and only then to getBoundingClientRect() as a last resort for
// positioning techniques neither of the above would catch.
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

// P74 (root cause LL): a real reported ad had NO <img>/<iframe> at all —
// just a bare, empty <a target="_blank" rel="sponsored" href="https://
// yo88chinhhang.com/reposecx-popup"></a> filling a full-viewport overlay,
// with a "close ad" button as its only sibling content. extractAdSignals()
// only ever scans img/iframe/ad-slot-div candidates, so a click-trap
// anchor with no image creative was invisible to it entirely — and since
// nothing was ever REMOVED for this popup, P69's overlay walk-up (which
// only ever runs FROM an already-removed element) never got a starting
// point either. Requires the anchor to be structurally bare (no children,
// no text — a normal in-content sponsored link has visible content, this
// pattern doesn't) AND to carry at least two independent ad signals on
// its own href/rel, the same "never alone" philosophy evaluateAdCandidate()
// already applies to images: a gambling-style brand token in the linked
// hostname (AD_BRAND_PATTERN_HOSTNAME_PREFIX — no trailing \b, same
// reasoning as P68) plus either an ad-path marker (AD_PATH_PATTERN) or an
// explicit rel="sponsored" (the standard, unambiguous "this is a paid
// link" marker Google's own guidelines call for).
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
        label: GAMBLING_AD_LABEL,
        sequence: `<a> href="${href.slice(0, 80)}" rel="${rel}" (bare click-trap anchor${
          overlay ? ', full-viewport overlay' : ''
        })`
      }
    });
  }
  return found;
}

// P75: removeAdElements()'s log used to assume every removed element was
// image-like (alt/src) — true for the original <img>/<iframe>/ad-slot
// candidates, but not for P74's bare <a> click-traps, which have neither
// attribute and always logged as a blank, uninformative `<a> alt=""
// src=""`. Describes each tag type by whichever attributes actually
// identify it.
function describeRemovedElement(el) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') {
    return `<a> href="${(el.getAttribute('href') || '').slice(0, 80)}" rel="${(el.getAttribute('rel') || '').trim()}"`;
  }
  return `<${tag}> alt="${(el.getAttribute('alt') || '').trim()}" src="${(el.getAttribute('src') || '').slice(0, 80)}"`;
}

// P76 (root cause MM): removing a whole ANCESTOR SUBTREE (an overlay —
// backdrop + nested divs + a close button, sometimes more) via .remove()
// is a categorically bigger risk than removing one small leaf ad element.
// A real report on a Next.js-built film site showed the SITE'S OWN bundle
// throwing uncaught "insertBefore"/"removeChild" NotFoundError, and the
// whole page going black, right after an overlay was removed. React (and
// most SPA frameworks) keep their OWN virtual-DOM tree in sync with the
// real DOM; deleting a node they still hold a reference to doesn't error
// at the point of removal (our .remove() call succeeds fine) — it
// corrupts the FRAMEWORK's bookkeeping, so the NEXT time it tries to
// reconcile that part of the tree (a state update, a timer, anything),
// its own native insertBefore/removeChild calls fail because the node
// they expect is simply gone. A single leaf element (an <img>, an
// <iframe>, a bare anchor) has been removed this way across many rounds
// with no such failure ever reported — but an entire popup subtree,
// plausibly wired into the framework's own event handlers/state/refs, is
// a different risk category. So: HIDE the overlay (display:none — same
// visual/functional result, page no longer blocked, nothing to click)
// instead of physically detaching it. The framework still finds every
// node exactly where it left it, just invisible, so its reconciler never
// discovers anything missing. Leaf elements (no overlay found) are
// unaffected — still deleted outright, matching P49's original design
// intent (the user's explicit choice for THAT case), since only the
// large-subtree-removal path has ever been implicated in this failure.
// P79 (root cause MM follow-up 2): a real report showed a hidden overlay
// resurfacing — the ONLY property that reverted was `display` (it came
// back as `display: flex`); `pointer-events: none !important`, set in
// the SAME call, was still intact. That split is the tell: the site's
// own popup-timer script (the div carried `time-click-close`/
// `time-click-image-to-hide` attributes, i.e. it manages its own show/
// hide timing) did a plain `el.style.display = 'flex'` later. `!important`
// on an INLINE style only wins a cascade fight against a DIFFERENT,
// lower-priority rule — it does nothing to stop the exact same property
// being reassigned outright in the exact same inline declaration; there's
// no "cascade" within one declaration block, just an overwrite. The fix
// is a real cascade-level defense: an injected STYLESHEET rule with
// !important. Per the CSS cascade, ANY !important author declaration
// (inline or stylesheet) outranks ANY non-important one — so a
// stylesheet rule targeting [data-risk-ext-hidden] with !important beats
// the site's later non-important inline `display: flex` regardless of
// write order, something the inline-only approach structurally could not
// do. Injected once (ensureHideStyleInjected(), idempotent) rather than
// per element.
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
  // Marks this subtree as already-handled — see AD_EXCLUDED_ANCESTOR_
  // SELECTOR's own comment: without this, a hidden-but-still-connected
  // overlay's contents would keep re-qualifying as "found" on every
  // later scan for as long as the page's MutationObserver keeps running.
  // Also the selector the injected stylesheet rule above targets, so
  // setting it is what actually activates the robust, cascade-level hide
  // — the inline setProperty() calls above are now a fast first line of
  // defense, not the only one.
  el.setAttribute('data-risk-ext-hidden', '1');
}

// improvements.txt P49 (root cause W): qualifying ad elements are deleted
// outright (the user's explicit choice over a placeholder) — this is the
// ONLY DOM-mutating behavior in the whole extension; every other
// detection path only reports (badge/console), never touches page
// content. Scoped strictly to elements extractAdSignals() itself
// identified (direct pattern matches and P48 cluster-inferred siblings)
// — text-flagged segments from the NLI classifier are never touched.
// P76: the overlay branch below hides rather than deletes — see
// hideOverlayElement()'s own comment for why.
function removeAdElements(elements) {
  const removed = [];
  for (const el of elements) {
    if (!el.isConnected) continue;
    // P69: act on the enclosing full-viewport overlay INSTEAD of just
    // the inner element when one is found — hiding (P76) or removing the
    // overlay already takes the original element with it visually/
    // structurally (it's a descendant), so there's no separate step
    // needed for el itself. If two qualifying elements share the same
    // overlay, the second one's `el.isConnected` check above still
    // returns true (P76 no longer detaches the subtree — it's still
    // "connected", just hidden), so it would be found and hidden again
    // here — harmless, hideOverlayElement() is idempotent.
    //
    // P77 (root cause MM follow-up): the crash P76 was meant to fix
    // STILL happened afterward — traced to a gap in P76 itself, not a
    // failure of the hide approach. findBareOverlayAdAnchors() (P74/P75)
    // can already resolve ITS OWN target to the overlay div itself (not
    // just the triggering anchor) when its computed-style check
    // succeeds — so by the time such an overlay reaches THIS loop, `el`
    // IS the overlay, not merely a descendant of one. The
    // ancestor-only findEnclosingOverlay(el) call below only ever looks
    // ABOVE el, so it never recognized el-itself-as-overlay, silently
    // fell through to the leaf branch, and called el.remove() directly
    // on the overlay — reintroducing the exact crash P76 was meant to
    // prevent. Checking el itself first closes that gap; safe to check
    // BOTH inline and computed style here (unlike the ancestor walk
    // below, kept deliberately narrower/inline-only per P69's original
    // reasoning) since this is the exact element about to be acted on,
    // not a broad upward walk from it.
    const selfIsOverlay = looksLikeFullViewportOverlay(el) || looksLikeFullViewportOverlayComputed(el);
    const overlay = selfIsOverlay ? el : findEnclosingOverlay(el);
    if (overlay) {
      removed.push(
        `<${overlay.tagName.toLowerCase()}> (full-viewport overlay wrapping a removed ad, HIDDEN not deleted — P76) id="${(overlay.id || '').trim()}"`
      );
      hideOverlayElement(overlay);
      continue;
    }
    // P75 (root cause LL follow-up): this log used to always read
    // alt/src, which are attributes <img> carries — for a P74 bare
    // <a> click-trap (no alt/src at all), that always printed a
    // useless `<a> alt="" src=""`, reported as a "weird log" giving no
    // hint of WHAT was actually removed. Tag-aware now.
    removed.push(describeRemovedElement(el));
    el.remove();
  }
  // Destructive action — always log what was actually removed, not just
  // that ad scanning happened, so a user who has the console open can
  // see exactly what disappeared and why (extractAdSignals()'s own log
  // shows counts/candidates; this shows the specific elements deleted).
  if (removed.length > 0) {
    console.log(`[risk-ext] removed/hidden ${removed.length} gambling ad element(s):`, removed);
    recordExposure('adsRemoved', removed.length); // P96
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

  // P74 (root cause LL): a separate candidate class with no image/iframe
  // signal at all — see findBareOverlayAdAnchors()'s own comment. Merged
  // in here so every caller of extractAdSignals() (the initial scan and
  // the debounced rescan) picks these up automatically, same as any other
  // ad signal, instead of needing a separate parallel code path.
  for (const target of findBareOverlayAdAnchors()) {
    if (qualifyingElements.has(target.element)) continue;
    qualifyingElements.add(target.element);
    signals.push(target.signal);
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
  // P35) — not for flag/no-flag decisions (that's decideTextFlag()'s job
  // entirely), just so renderBadges() can tell a clean "no risk detected"
  // apart from a borderline one when nothing flagged.
  const best = {};
  for (const r of results) {
    if (!r) continue;
    const neutralScore = neutralScoreOf(r);
    r.labels.forEach((label, i) => {
      if (label === NEUTRAL_LABEL) return;
      const score = r.scores[i];
      if (!best[label] || score > best[label].score) {
        // pooled recorded per-entry (P70) so renderBadges() can tell whether
        // THIS specific displayed score came from a pooled segment, instead
        // of a page-wide pooledCount that could reference an unrelated one.
        best[label] = { score, sequence: r.sequence, neutralScore, pooled: !!r.pooled };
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

// P73 (root cause KK): a page's CONTENT (what the text says) and its ADS
// (what's being advertised ON it) are independent signals about
// different things — decideFlag() used to pool BOTH into one array and
// show only the single highest-scoring hit as "the" badge. A real report
// showed exactly why that's misleading: an ad-heavy page's 5 gambling ad
// banners were found and removed (logged), but the badge showed
// "borderline — 85% (social casino...)" with no mention of the ads at
// all — the page's weaker TEXT signal was all that got shown, silently
// hiding a much stronger, already-acted-on AD detection. Split into two
// independent decisions (this function for ads, decideTextFlag() below
// for text); renderBadges() shows a badge for each that has something to
// report, per the user's explicit request, instead of one badge picking
// a single "winner" between two unrelated kinds of evidence.
function decideAdFlag(imageSignals) {
  if (!imageSignals || imageSignals.length === 0) return null;
  // AD_MATCH_CONFIDENCE is always >= HIGH_CONFIDENCE_THRESHOLD by design
  // (see its own comment) — a single ad signal already qualifies alone,
  // no 2-signal corroboration requirement the way text needs below.
  return { label: imageSignals[0].label, score: AD_MATCH_CONFIDENCE, sequence: imageSignals[0].sequence, source: 'ad' };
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
// choice isn't. Scoped to TEXT results only (P73) — see decideAdFlag()
// above for the independent ad-signal decision.
function decideTextFlag(results) {
  const qualifying = [];
  for (const r of results) {
    if (!r) continue;
    const neutralScore = neutralScoreOf(r);
    r.labels.forEach((label, i) => {
      if (label === NEUTRAL_LABEL) return;
      const score = r.scores[i];
      if (!segmentQualifies(score, r.sequence, neutralScore)) return;
      // pooled carried through (P70) so renderBadges() can gate the
      // "combined from multiple short page fragments" caveat on whether
      // the segment actually DISPLAYED was pooled, not just whether any
      // pooled segment exists anywhere in the page's results.
      qualifying.push({ label, score, sequence: r.sequence, pooled: !!r.pooled });
    });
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

// 2026-09-11 UX fix: every badge now carries its own small "×" close
// button (onClose) — purely a visual, in-memory dismissal for THIS badge,
// THIS page load (see renderBadges()'s dismissedKinds param below); it
// does not persist and is unrelated to P97's per-origin whitelist. The
// text lives in a child <span> (exposed as badge._textEl, a plain JS
// property, not a DOM attribute) rather than directly in badge.textContent
// specifically so renderBadges() can still safely do
// `contentBadge._textEl.textContent += ...` afterward (its own
// textContent would otherwise include the "×" button's own text and
// collapse the whole structure back into a single text node).
function makeBadgeElement(text, kind, onClose) {
  const badge = document.createElement('div');
  const { background, color, border } = badgePalette(kind);
  Object.assign(badge.style, {
    background,
    color,
    border: `1px solid ${border}`,
    borderRadius: '8px',
    padding: '6px 24px 6px 10px',
    fontSize: '12px',
    fontFamily: 'system-ui, sans-serif',
    boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
    maxWidth: '360px',
    position: 'relative'
  });

  const textEl = document.createElement('span');
  textEl.textContent = text;
  badge.appendChild(textEl);
  badge._textEl = textEl;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', 'Dismiss');
  Object.assign(closeBtn.style, {
    position: 'absolute',
    top: '2px',
    right: '4px',
    background: 'transparent',
    border: 'none',
    color: 'inherit',
    fontSize: '15px',
    lineHeight: '1',
    cursor: 'pointer',
    padding: '2px 4px'
  });
  closeBtn.addEventListener('click', onClose);
  badge.appendChild(closeBtn);

  return badge;
}

// P73 (root cause KK): two independent badges instead of one merged
// badge that picked a single "winner" between an ad detection and a
// text-content classification. A real report showed exactly why that
// was misleading: an ad-heavy page's 5 gambling ad banners were found
// and removed (logged to the console), but the badge showed "borderline
// — 85% (social casino...)" with no mention of the ads at all — the
// page's much weaker TEXT signal was all that got shown, silently
// hiding a far stronger, already-acted-on AD detection. Now: an AD
// badge (only rendered when decideAdFlag() found at least one qualifying
// ad signal) and a CONTENT badge (always rendered once there's
// classifier data to show — flagged / borderline / clean, the same
// three states the old single badge had). Stacked in a flex container
// instead of hardcoded pixel offsets, so message-length differences
// can't make the two badges overlap.
// P78 (i18n): `lang` selects which of i18n.js's STRINGS table to render
// with — see main()'s uiLanguage plumbing below for where it comes from.
// Internal label strings (textFlag.label, topLabel) stay the exact
// English text the classifier itself was scored against; displayLabel()
// (i18n.js) is the only place that translates them for showing on the
// page, keeping the classifier-facing and user-facing text cleanly
// separate.
// dismissedKinds (Set of 'ad'/'content') and onDismissBadge(kind) are new
// 2026-09-11 (UX fix): renderBadges() is called fresh on every rescan, so
// closing a badge needs to be remembered SOMEWHERE outside this function
// or the very next rescan would silently resurrect it — the caller (see
// main()'s render()) owns that Set and passes it in, then re-renders when
// onDismissBadge() reports a close.
function renderBadges(best, adFlag, textFlag, untranslatableCount, lang, dismissedKinds, onDismissBadge) {
  const existingContainer = document.getElementById('__risk_ext_badge_container');
  if (existingContainer) existingContainer.remove();

  const children = [];

  if (adFlag && !dismissedKinds.has('ad')) {
    children.push(
      makeBadgeElement(
        `⚠️ ${t('badge_ad_flagged', lang, { score: (adFlag.score * 100).toFixed(0) })}`,
        'flagged',
        () => onDismissBadge('ad')
      )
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
  // aggregate()'s output (best) is derived only from NLI results — skip
  // the CONTENT badge only when there's truly nothing to show yet (no
  // text flag AND no classifier data at all), not just because one of
  // the two signals is empty.
  if ((isFlagged || topLabel !== null) && !dismissedKinds.has('content')) {
    const displayLabelInternal = isFlagged ? textFlag.label : topLabel;
    const displayScore = isFlagged ? textFlag.score : topScore;
    const translatedLabel = displayLabel(displayLabelInternal, lang);
    // improvements.txt P35: a "no risk detected" reading has, until now,
    // looked identical whether the top score cleanly lost to neutral or
    // barely lost by the same margin that would have blocked a flag via
    // NEUTRAL_MARGIN (e.g. root cause M's anime-synopsis examples, where
    // "ad" edged out neutral by under a point). Reuses NEUTRAL_MARGIN
    // itself — the same bar segmentQualifies() already holds real flags
    // to — purely for this display distinction, not flag/no-flag logic.
    const isBorderline = !isFlagged && topLabel !== null && topScore - topNeutralScore < NEUTRAL_MARGIN;

    const contentBadge = makeBadgeElement(
      isFlagged
        ? `⚠️ ${t('badge_content_flagged', lang, { label: translatedLabel, score: (displayScore * 100).toFixed(0) })}`
        : isBorderline
        ? `⚠️ ${t('badge_borderline', lang, { label: translatedLabel, score: (displayScore * 100).toFixed(0) })}`
        : `✓ ${t('badge_clean', lang, { score: (displayScore * 100).toFixed(0) })}`,
      isFlagged ? 'flagged' : isBorderline ? 'borderline' : 'clean',
      () => onDismissBadge('content')
    );
    // improvements.txt root cause O: segments that needed translation but
    // couldn't get it (built-in API not present, or its model isn't
    // downloaded yet — offscreen.js's local-model fallback was removed)
    // are skipped rather than classified badly, so this reading may be
    // incomplete rather than merely lower-confidence. The toolbar icon
    // itself also lights up for this (background.js), so the
    // notification isn't only visible on pages that render a badge.
    // Appends to _textEl specifically, not the badge itself (see
    // makeBadgeElement's own comment — the badge now also holds a close
    // button as a sibling element).
    if (untranslatableCount > 0) {
      const countPhrase =
        lang === 'vi' ? `${untranslatableCount} đoạn văn bản` : `${untranslatableCount} segment${untranslatableCount > 1 ? 's' : ''}`;
      contentBadge._textEl.textContent += t('badge_untranslatable', lang, { countPhrase });
    }
    // improvements.txt P31/P70: a result built on a pooled franken-segment
    // (several short, otherwise-unrelated page fragments concatenated
    // only to clear the length floor — see offscreen.js's
    // poolShortSegments()) shouldn't read identically to one built on a
    // single coherent block of real text. Gated on whether the segment
    // actually DISPLAYED was itself pooled, not on whether any pooled
    // segment exists anywhere in the page's results (P73: this is now
    // moot for the ad badge specifically — ad signals are never pooled,
    // and the two badges are fully separate now anyway).
    const displayIsPooled = isFlagged ? !!textFlag.pooled : topPooled;
    if (displayIsPooled) {
      contentBadge._textEl.textContent += t('badge_pooled', lang);
    }
    children.push(contentBadge);
  }

  if (children.length === 0) return;

  // P97: only offer to dismiss when something was actually flagged/acted
  // on — not for a clean or borderline reading, where there's nothing a
  // user would need recourse from.
  if (adFlag || isFlagged) {
    const dismissButton = document.createElement('button');
    dismissButton.type = 'button';
    dismissButton.textContent = t('badge_dismiss', lang);
    Object.assign(dismissButton.style, {
      background: 'rgba(255,255,255,0.9)',
      color: '#374151',
      border: '1px solid #d1d5db',
      borderRadius: '6px',
      padding: '3px 8px',
      fontSize: '11px',
      fontFamily: 'system-ui, sans-serif',
      cursor: 'pointer'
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
  document.body.appendChild(container);
}

(function main() {
  // P97 (root cause WW): checked BEFORE any scanning at all — not just
  // before rendering — so a dismissed origin gets neither ad detection/
  // removal nor text classification on its next load, matching the
  // motivating case (root cause Y's ad-detection false positive, not a
  // text one). chrome.storage.local.get is async, so this adds one small
  // round trip ahead of everything else in main() on EVERY page load
  // (typically sub-millisecond) — accepted as the cost of not having a
  // synchronous "am I whitelisted" check available.
  chrome.storage.local.get(WHITELIST_STORAGE_KEY, (result) => {
    const whitelist = (result && result[WHITELIST_STORAGE_KEY]) || {};
    if (whitelist[location.hostname]) {
      console.log(`[risk-ext] P97: "${location.hostname}" is dismissed — skipping all scanning`);
      return;
    }
    runMain();
  });

  function runMain() {
    const segments = extractSegments();

    // Mutable state re-render() below closes over — updated both by the
    // one-time classify round trip and by the ad-signal rescans further
    // down (improvements.txt root cause N).
    const initialAds = extractAdSignals();
    let latestImageSignals = initialAds.signals;
    let latestResults = [];
    let latestUntranslatableCount = 0;
    // P96: guards recordExposure('flagged', ...) below so a page/route logs
    // AT MOST once, no matter how many times render() re-runs (every
    // rescan) — reset on each genuine SPA route change (handleSoftNavigation
    // below), since a new route is logically a new "page" for this count.
    let exposureLoggedForThisPage = false;
    // P91: tracks what classifySegments() was last actually called with, so
    // the debounced rescan below can tell "content genuinely changed since
    // we last classified" from "nothing new, don't bother reclassifying".
    let lastClassifiedSegmentsKey = null;
    // P91: bounds how many late-boot reclassify retries this page/route
    // gets — see TEXT_RECLASSIFY_MAX_ATTEMPTS's own comment. Reset on each
    // genuine SPA route change (handleSoftNavigation() below), since a new
    // route can independently need its own late-boot grace period.
    let textReclassifyAttemptsRemaining = TEXT_RECLASSIFY_MAX_ATTEMPTS;
    // P90: bumped on every classifySegments() call; a response is only
    // applied if it's still the MOST RECENTLY issued request by the time it
    // arrives — otherwise it's a stale response from a superseded call
    // (now a real possibility with multiple classifySegments() call sites:
    // initial load, P90's SPA-route reclassify, P91's late-boot retry) and
    // applying it would overwrite newer, more correct state with older data.
    let classifyRequestId = 0;
    // P78 (i18n): sensible default while the real preference loads
    // (matches i18n.js's DEFAULT_UI_LANGUAGE) — updated in place, then
    // re-rendered, once chrome.storage.local resolves below. Async, so an
    // extremely early render() (the very next line) may briefly use the
    // default before the real value arrives; renderBadges() re-runs on
    // every state change anyway, so this self-corrects immediately.
    let uiLanguage = DEFAULT_UI_LANGUAGE;
    // 2026-09-11 UX fix: which badge "kind" ('ad'/'content') the user has
    // closed via its own "×" — renderBadges() is rebuilt from scratch on
    // every rescan, so without this a closed badge would just reappear on
    // the next one. Session/route-scoped only (reset on SPA route change
    // below), and purely visual — unrelated to P97's per-origin whitelist,
    // and doesn't affect recordExposure() (computed from the raw flags,
    // before this filter, in render() below).
    let dismissedBadgeKinds = new Set();
    removeAdElements(initialAds.elements); // P49 — see removeAdElements()'s own comment

    function render() {
      const adFlag = decideAdFlag(latestImageSignals);
      const textFlag = decideTextFlag(latestResults);
      // P96: log at most once per page/route, the first time either signal
      // actually flags something — not on every re-render (render() runs on
      // every rescan, which would otherwise massively over-count). Uses the
      // RAW flags, not filtered by dismissedBadgeKinds — closing a badge
      // visually shouldn't erase that it was actually found.
      if ((adFlag || textFlag) && !exposureLoggedForThisPage) {
        exposureLoggedForThisPage = true;
        recordExposure('flagged', 1);
      }
      renderBadges(aggregate(latestResults), adFlag, textFlag, latestUntranslatableCount, uiLanguage, dismissedBadgeKinds, (kind) => {
        dismissedBadgeKinds.add(kind);
        render();
      });
    }

    chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY, (result) => {
      if (result && result[UI_LANGUAGE_STORAGE_KEY] && result[UI_LANGUAGE_STORAGE_KEY] !== uiLanguage) {
        uiLanguage = result[UI_LANGUAGE_STORAGE_KEY];
        render();
      }
    });

    // P73: render immediately if the initial synchronous scan already found
    // ads — the AD badge is independent of text classification (which can
    // take several seconds, especially on the first run downloading the
    // model) and shouldn't wait on it. Harmless no-op if nothing was found
    // (render() itself is a no-op with nothing to show yet).
    render();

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
    // P83 (root cause QQ): refactored from an anonymous one-shot IIFE into
    // a named, re-callable function — see the pageshow/bfcache handler
    // below, which needs to start a FRESH observer window, not just run
    // once at initial page load.
    function watchForLateAds() {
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
        // P73 (root cause KK): the fast path below used to ONLY remove
        // qualifying elements — it never fed their signals into
        // latestImageSignals or called render(), so the badge never
        // reflected anything this path caught. A real report showed the
        // consequence: 5 ad banners, all independently brand-matching
        // (Net88/Gem88/UK88/cm88/Yo88), got found and removed together —
        // almost certainly by THIS fast path, given they arrived in one
        // mutation batch — but the badge still showed a stale "borderline"
        // text-only reading, with no ad badge at all. Worse, because the
        // debounced rescan below only finds elements STILL PRESENT in the
        // DOM, and the fast path had already deleted them by the time it
        // ran, the debounced rescan's own re-scan found nothing left to
        // report either — the detection was real and the removal worked,
        // but the badge silently never learned about it. Fixed by
        // recording each qualifying element's signal here too.
        const fastPathMatches = [];
        const fastPathSignals = [];
        for (const mutation of mutations) {
          if (mutation.type === 'attributes') {
            const el = mutation.target;
            if (el.nodeType === Node.ELEMENT_NODE && el.matches('img, iframe') && !el.closest(AD_EXCLUDED_ANCESTOR_SELECTOR)) {
              const evaluation = evaluateAdCandidate(el);
              if (evaluation.qualifies) {
                fastPathMatches.push(el);
                fastPathSignals.push(evaluation.signal);
              }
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
              const evaluation = evaluateAdCandidate(el);
              if (evaluation.qualifies) {
                fastPathMatches.push(el);
                fastPathSignals.push(evaluation.signal);
              }
            }
          });
        }
        if (fastPathMatches.length > 0) {
          removeAdElements(fastPathMatches);
          latestImageSignals = latestImageSignals.concat(fastPathSignals);
          render();
        }

        if (debounceTimer) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          const fresh = extractAdSignals();
          removeAdElements(fresh.elements);
          // P73: ACCUMULATE, don't replace — elements already found (and
          // removed, by either this pass or the fast path above) are gone
          // from the DOM and will never reappear in a later `fresh` scan,
          // so replacing latestImageSignals wholesale would silently drop
          // them from the badge the moment a LATER pass found even one
          // new signal. Re-rendering on every non-empty fresh scan (not
          // just when the running total increases) keeps the badge
          // current without this footgun.
          if (fresh.signals.length > 0) {
            latestImageSignals = latestImageSignals.concat(fresh.signals);
            render();
          }
          // P91 (root cause SS): a real report — a service-worker-backed
          // site rendered only a loading-placeholder shell at document_idle
          // (root went from 0 to 4 children ~536ms after `load`), so the
          // one-shot classifySegments() call at the bottom of main() had
          // nothing real to classify yet — it sent the placeholder text
          // itself ("chikari didn't finish loading.") and never learned
          // about the site's actual content once it finally mounted. This
          // observer is already re-scanning the DOM for ad signals on every
          // mutation batch; extending the same debounced pass to also
          // re-extract TEXT segments and reclassify whenever they've
          // genuinely changed since the last attempt closes the same gap
          // for text that P54/P57/P60 already closed for ad images —
          // capped via textReclassifyAttemptsRemaining so this can't turn
          // into an unbounded reclassify loop on a page whose text keeps
          // changing for other reasons (see TEXT_RECLASSIFY_MAX_ATTEMPTS's
          // own comment).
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
      // P55 (root cause Z): 15s was long enough for one-time lazy-load
      // injection (the original problem this observer solved) but too
      // short to keep up with a site that actively re-inserts removed ads
      // — a different, longer-running problem. Extended to ~2 minutes as
      // reasonable hardening; this does NOT fully solve indefinite
      // re-injection (a site retrying forever would still eventually
      // outlast this), just outlasts realistic real-world cases.
      setTimeout(() => observer.disconnect(), 120000);
    }
    watchForLateAds();

    // P83 (root cause QQ): a real report — ad removal "didn't work at all"
    // on some page loads (not a single ad removed), but a full refresh of
    // the SAME page fixed it every time. Classic symptom of Chrome's back/
    // forward cache (bfcache): restoring a page from it does NOT re-run
    // content scripts — document_idle, and everything in main() above,
    // never fires again — while a full refresh always bypasses bfcache
    // entirely, which is exactly why it "just worked." The pageshow
    // event's `persisted` flag is Chrome's own signal for "this page was
    // just restored from bfcache, not freshly loaded." On that signal: an
    // immediate rescan (catches ads already sitting in the DOM at the
    // moment of restoration) AND a FRESH watchForLateAds() call (catches
    // ads the site's own script inserts asynchronously shortly after
    // resuming — the ORIGINAL 120-second observer window may have already
    // elapsed and disconnected long before the user navigated away and
    // back, especially for a page they'd already been browsing a while).
    window.addEventListener('pageshow', (event) => {
      if (!event.persisted) return;
      const fresh = extractAdSignals();
      removeAdElements(fresh.elements);
      if (fresh.signals.length > 0) {
        latestImageSignals = latestImageSignals.concat(fresh.signals);
        render();
      }
      watchForLateAds();
    });

    // P87 (root cause QQ follow-up): P83's bfcache fix didn't fully resolve
    // the "ad removal didn't work, refresh fixed it" report — SPA (single-
    // page-app) client-side route changes are a separate, likely MORE
    // common cause of the exact same symptom. Sites like the ones this
    // project has been tested against (Next.js-based) commonly navigate
    // between "pages" via the History API (history.pushState/replaceState)
    // rather than a real browser navigation — the URL and on-screen content
    // change, but document_idle never fires again, so main() never
    // restarts, and if the ORIGINAL watchForLateAds() window (120s) had
    // already elapsed by the time the user browsed to a DIFFERENT in-app
    // route, nothing would ever notice that route's ads. A real refresh
    // always forces a genuine navigation, restarting everything fresh —
    // exactly why it "just worked" every time. Wrapping pushState/
    // replaceState (a standard, low-risk technique — the original method
    // is always called via .apply(), so page behavior is unaffected) plus
    // listening for popstate (back/forward within an SPA) covers the two
    // ways a client-side router changes the URL.
    // P90 (root cause RR): a real report — the CONTENT badge showed a
    // flagged score, but manually checking every segment actually on the
    // page found nothing close to it. Root cause: a client-side (SPA) route
    // change is logically a DIFFERENT page, but this handler never reset
    // latestResults/latestUntranslatableCount, and never reset
    // latestImageSignals either (only ever concatenated new ad signals onto
    // it) — so both the TEXT classification (score, label, the "borderline"
    // vs "flagged" state, and the console's "per-segment results" log) and
    // the running ad-signal list kept describing whichever route was loaded
    // at the ORIGINAL document_idle, no matter how many further in-app
    // routes the user visited afterward. P83/P87 already re-scan ADS
    // freshly on every route change (the elements themselves genuinely do
    // get found/removed correctly) — the bug was specifically that the
    // OLD route's accumulated results/signals were never cleared, so a
    // stale reading kept being re-rendered (render() below) on top of
    // whatever the new route's own scan found. Reset first, then treat this
    // exactly like a fresh page: rescan ads AND re-run the full text
    // extract+classify round trip (classifySegments(), factored out of
    // main()'s own tail for exactly this reuse).
    let lastKnownHref = location.href;
    function handleSoftNavigation() {
      if (location.href === lastKnownHref) return;
      lastKnownHref = location.href;
      latestImageSignals = [];
      latestResults = [];
      latestUntranslatableCount = 0;
      // P96: a new SPA route is logically a new "page" for exposure-logging
      // purposes too, same reasoning as the resets above.
      exposureLoggedForThisPage = false;
      // 2026-09-11 UX fix: a badge closed on the OLD route shouldn't stay
      // hidden on a new one that hasn't shown anything yet — same "new
      // route is a new page" reasoning as the other resets here.
      dismissedBadgeKinds = new Set();
      // P91: a new route gets its own late-boot grace period — it can
      // independently render an initial loading placeholder before its real
      // content mounts, same as a fresh page load can.
      textReclassifyAttemptsRemaining = TEXT_RECLASSIFY_MAX_ATTEMPTS;
      const fresh = extractAdSignals();
      removeAdElements(fresh.elements);
      latestImageSignals = fresh.signals;
      render(); // clears any stale badge immediately, before classifySegments()'s async round trip resolves
      classifySegments(extractSegments());
      watchForLateAds();
    }
    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      history[method] = function (...args) {
        const result = original.apply(this, args);
        handleSoftNavigation();
        return result;
      };
    }
    window.addEventListener('popstate', handleSoftNavigation);

    // P90 (root cause RR): factored out of the bottom of main() so
    // handleSoftNavigation() (below) can re-run the SAME classify round
    // trip for a new SPA route, not just the ad-signal rescan it already
    // did — see handleSoftNavigation()'s own comment for the bug this
    // closes. P91: also called from watchForLateAds()'s debounced rescan
    // now (late-boot retry) — see classifyRequestId's own comment above for
    // why a stale-response guard became necessary once there were multiple
    // call sites that can each fire while an earlier call is still pending.
    function classifySegments(newSegments) {
      const requestId = ++classifyRequestId;
      lastClassifiedSegmentsKey = JSON.stringify(newSegments);
      if (newSegments.length === 0) {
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
            render();
          }
        );
      });
    }

    classifySegments(segments);
  } // end runMain()
})();
