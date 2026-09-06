// background.js — MV3 service worker
//
// Role: only ensures the offscreen document exists. It does NOT relay the
// classification call itself anymore — MV3 service workers can be
// recycled by Chrome while idle, even mid-await, and model loading /
// inference can easily take longer than that idle window (especially the
// first run, downloading the weights). That was causing "message channel
// closed before a response was received". The offscreen document has no
// such idle-recycling problem, so content.js now talks to it directly for
// the actual classification (see content.js) — this worker's only job is
// the fast, cheap step of making sure that document exists first.

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
let creatingOffscreenDocument = null;

// Bookkeeping for the toolbar popup's benefit (see popup.js): which
// built-in-translation model download(s) still need a user gesture to
// start. offscreen.js can't write this to chrome.storage.local itself —
// offscreen documents turn out to have a much narrower extension-API
// surface than other extension pages (confirmed by two rounds of user bug
// reports: chrome.runtime messaging works there, chrome.storage.local does
// not) — so it relays through this service worker instead, which is a
// normal, fully-privileged extension context.
const PENDING_DOWNLOADS_KEY = 'pendingTranslationDownloads';

async function markTranslationPending({ languageDetector, sourceLanguage } = {}) {
  const { [PENDING_DOWNLOADS_KEY]: pending = { languageDetector: false, sourceLanguages: [] } } =
    await chrome.storage.local.get(PENDING_DOWNLOADS_KEY);
  if (languageDetector) pending.languageDetector = true;
  if (sourceLanguage && !pending.sourceLanguages.includes(sourceLanguage)) {
    pending.sourceLanguages.push(sourceLanguage);
  }
  await chrome.storage.local.set({ [PENDING_DOWNLOADS_KEY]: pending });
}

async function clearTranslationPending({ languageDetector, sourceLanguage } = {}) {
  const { [PENDING_DOWNLOADS_KEY]: pending } = await chrome.storage.local.get(PENDING_DOWNLOADS_KEY);
  if (!pending) return;
  let changed = false;
  if (languageDetector && pending.languageDetector) {
    pending.languageDetector = false;
    changed = true;
  }
  if (sourceLanguage && pending.sourceLanguages.includes(sourceLanguage)) {
    pending.sourceLanguages = pending.sourceLanguages.filter((l) => l !== sourceLanguage);
    changed = true;
  }
  if (changed) await chrome.storage.local.set({ [PENDING_DOWNLOADS_KEY]: pending });
}

// This extension's first target audience is Vietnamese speakers, whose
// pages are the ones that most need translation before classification. On
// first install (not on every dev-reload — chrome.runtime.onInstalled's
// reason is 'update' for those, not 'install'), seed the popup's pending
// list with vi->en (and the language detector) so the popup this opens
// below already has something concrete to offer with one click, instead
// of showing "nothing pending" until the user happens to visit a
// Vietnamese page first and silently gets routed to the lower-quality
// local fallback model in the meantime.
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== 'install') return;
  markTranslationPending({ languageDetector: true, sourceLanguage: 'vi' })
    .catch((err) => console.warn('[background] could not seed default pending translation:', err))
    .finally(() => {
      chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
    });
});

// improvements.txt root cause O / P39: "most convenient way for the user"
// to learn translation needs to be enabled — a badge on the toolbar icon
// itself (Chrome's standard "there's something to look at" pattern, no
// popup forced open, no extra permission needed beyond the existing
// "action" key). Reacts to chrome.storage.onChanged below rather than
// being called explicitly everywhere pending state changes, so it stays
// correct regardless of who wrote to storage — markTranslationPending()/
// clearTranslationPending() in this file, or popup.js writing directly
// after a successful download.
async function updateToolbarBadge() {
  const { [PENDING_DOWNLOADS_KEY]: pending } = await chrome.storage.local.get(PENDING_DOWNLOADS_KEY);
  const hasPending = !!(pending && (pending.languageDetector || (pending.sourceLanguages || []).length > 0));
  if (hasPending) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    await chrome.action.setTitle({
      title: 'Digital Risk Awareness — click to enable on-device translation (needed to classify some pages)'
    });
  } else {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setTitle({ title: 'Digital Risk Awareness' });
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[PENDING_DOWNLOADS_KEY]) {
    updateToolbarBadge().catch((err) => console.warn('[background] could not update toolbar badge:', err));
  }
});
// Service workers can be recycled and restarted at any time — re-check
// current storage state whenever this file (re-)runs, rather than only
// reacting to changes from that point on, so a badge state from before a
// restart isn't lost.
updateToolbarBadge().catch((err) => console.warn('[background] could not initialize toolbar badge:', err));

async function hasOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  return existingContexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  if (creatingOffscreenDocument) {
    await creatingOffscreenDocument;
    return;
  }

  creatingOffscreenDocument = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: ['WORKERS'],
    justification:
      'Hosts an on-device text classification model (Transformers.js) used to detect gambling-related content. No data leaves the device.'
  });

  try {
    await creatingOffscreenDocument;
  } finally {
    creatingOffscreenDocument = null;
  }
}

// improvements.txt root cause CC (P58c, revised by P62): some sites
// navigate the WHOLE page to a gambling site on any click anywhere, not
// just a click on a visible link. Originally assumed this had to be a
// JS click handler forcing window.location (since a native <a href>
// only ever navigates when the anchor ITSELF is clicked) — a REAL
// captured example proved that assumption wrong: it was transitionType
// 'link' with a 'server_redirect' qualifier, landing on a URL carrying
// `utm_medium=popunder`. That's a full-page overlay <a href> pointing at
// an ad-network tracking URL, which then issues an HTTP redirect to the
// actual gambling site — a real anchor click producing the exact same
// "click anywhere" user experience, just via a wide/invisible overlay
// rather than a script. See the onCommitted listener below for the
// current (broadened) detection logic and its accepted trade-off.
const GAMBLING_BRAND_PATTERN = /\b[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})\b/i;
const GAMBLING_KEYWORD_PATTERN =
  /\b(bet|betting|casino|slots?|jackpot|wager|free spins?|deposit bonus|poker|roulette|blackjack|sportsbook|no deposit|gambling|gamble)\b/i;
// Kept in sync BY HAND with content.js's AD_BRAND_PATTERN/GAMBLING_KEYWORDS
// — background.js is a separate execution context (a service worker)
// with no access to content.js's scope, and this project has no shared-
// module/bundler setup, so there's no way to import the same constant.
function looksLikeGamblingUrl(urlString) {
  try {
    const url = new URL(urlString);
    const haystack = `${url.hostname}${url.pathname}`;
    return GAMBLING_BRAND_PATTERN.test(haystack) || GAMBLING_KEYWORD_PATTERN.test(haystack);
  } catch {
    return false;
  }
}

// Tracks, per tab, the last committed main-frame URL that did NOT look
// like a gambling-pattern redirect — used as the revert target, since
// chrome.tabs.goBack() depends on session history that a script-driven
// redirect (e.g. via history.replaceState first) could leave in a
// state where "back" doesn't land where the user actually was.
const lastSafeUrlByTab = new Map();

chrome.webNavigation.onCommitted.addListener((details) => {
  const qualifiers = details.transitionQualifiers || [];
  // improvements.txt root cause CC (P62): a real captured example
  // proved the original client_redirect-only assumption wrong —
  // transitionType was 'link' (not a JS window.location assignment) and
  // transitionQualifiers was ['server_redirect'], landing on a URL with
  // `utm_medium=popunder` in its query string: a classic "popunder" ad
  // pattern, a real full-page overlay <a href> pointing at an ad-network
  // tracking URL that then issues an HTTP redirect to the actual
  // gambling site. This is case 1 (overlay anchor) from the original
  // writeup, not case 2 (JS-only redirect) — the "click anywhere on the
  // page" report does NOT imply a JS click handler the way this project
  // first assumed; a real full-page anchor produces the exact same
  // user-visible behavior. Broadened the trigger from client_redirect
  // ONLY to client_redirect OR server_redirect: a plain 'link' click
  // straight to a URL with NO redirect at all is left alone (the
  // clicked href already visibly WAS the destination, arguably within
  // the user's own view of where they were going); a redirect of either
  // kind having occurred means whatever was actually clicked did NOT
  // transparently show the final destination up front. Known residual
  // trade-off, accepted rather than solved: a genuinely intentional
  // click on a visible "sponsored" link that happens to route through
  // an affiliate/tracking redirect to a gambling-pattern domain would
  // also get reverted/closed here — indistinguishable from a hijack
  // using only webNavigation's metadata.
  const hasRedirectQualifier = qualifiers.includes('client_redirect') || qualifiers.includes('server_redirect');
  const matchesGamblingPattern = looksLikeGamblingUrl(details.url);
  // TEMPORARY diagnostic logging (improvements.txt root cause CC
  // follow-up): keep until this mechanism is confirmed working against
  // a real capture where the revert/close branch itself actually fires.
  console.log('[background][P58c-debug] navigation committed:', {
    tabId: details.tabId,
    frameId: details.frameId,
    url: details.url,
    transitionType: details.transitionType,
    transitionQualifiers: qualifiers,
    hasRedirectQualifier,
    matchesGamblingPattern
  });

  if (details.frameId !== 0) return; // main frame only below this point — an ad iframe navigating itself isn't this bug

  if (hasRedirectQualifier && matchesGamblingPattern) {
    const safeUrl = lastSafeUrlByTab.get(details.tabId);
    // improvements.txt root cause CC follow-up: the user confirmed this
    // hijack sometimes opens a NEW tab rather than redirecting the
    // current one. A freshly-opened tab has no prior "safe" page to
    // revert to (or its only prior navigation was 'about:blank', the
    // usual popup-then-redirect technique to dodge popup blockers) — in
    // that case there's nothing legitimate to go back to, so close the
    // tab outright instead of reverting it to a blank page and leaving
    // it lingering open.
    const hasRealSafeUrl = safeUrl && safeUrl !== 'about:blank';
    if (hasRealSafeUrl) {
      console.log(
        `[background] reverting a redirect to a gambling-pattern URL (tab ${details.tabId}): ${details.url} -> ${safeUrl}`
      );
      chrome.tabs.update(details.tabId, { url: safeUrl }).catch((err) => {
        console.warn('[background] could not revert redirected tab:', err);
      });
    } else {
      console.log(
        `[background] closing a tab with no legitimate prior page that redirected to a gambling-pattern URL (tab ${details.tabId}): ${details.url}`
      );
      chrome.tabs.remove(details.tabId).catch((err) => {
        console.warn('[background] could not close redirected tab:', err);
      });
    }
    return; // don't record the gambling URL itself as "safe"
  }

  lastSafeUrlByTab.set(details.tabId, details.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastSafeUrlByTab.delete(tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'background') return;

  if (message.type === 'ENSURE_OFFSCREEN') {
    ensureOffscreenDocument()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true; // fast operation, safe to keep the channel open for
  }

  if (message.type === 'MARK_TRANSLATION_PENDING') {
    markTranslationPending(message.payload || {})
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'CLEAR_TRANSLATION_PENDING') {
    clearTranslationPending(message.payload || {})
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});
