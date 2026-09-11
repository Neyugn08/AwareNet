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

// P78 (i18n): classic (non-module) MV3 service workers support
// importScripts() — the same mechanism this project uses everywhere else
// to share code across execution contexts with no bundler (see
// content_scripts' js array in manifest.json for content.js/i18n.js).
// Defines UI_LANGUAGE_STORAGE_KEY, DEFAULT_UI_LANGUAGE, t(), STRINGS.
importScripts('i18n.js');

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

// P78 (i18n): the user's chosen display language for badges/popup/
// toolbar text — set once, on first install, via welcome.html's language
// picker (see the onInstalled listener and the SET_UI_LANGUAGE message
// handler below). Defaults to DEFAULT_UI_LANGUAGE (i18n.js) for any
// install that predates this feature and so never saw the welcome page —
// that default is 'vi', matching this extension's original all-
// Vietnamese behavior, so an existing user sees no change.
async function setUiLanguage(language) {
  const lang = language === 'en' ? 'en' : 'vi';
  await chrome.storage.local.set({ [UI_LANGUAGE_STORAGE_KEY]: lang });
  // Previously this was unconditional on EVERY install regardless of who
  // was using it — now gated on the user's own choice: only pre-seed the
  // vi->en translator (+ language detector) if they picked Vietnamese.
  // An 'en' choice still allows on-demand translation later (content.js
  // marks a page's language as pending normally, same as always) — it
  // just isn't pre-seeded at install time for a user unlikely to need it.
  if (lang === 'vi') {
    await markTranslationPending({ languageDetector: true, sourceLanguage: 'vi' });
  }
  await updateToolbarBadge(); // refresh the tooltip text for the new language immediately
}

// On first install (not on every dev-reload — chrome.runtime.onInstalled's
// reason is 'update' for those, not 'install'), open a simple bilingual
// language-choice page instead of going straight to the translation-setup
// popup — see welcome.html/welcome.js. That page redirects to popup.html
// itself once a language is chosen (for 'vi': popup.html is where the
// actual, gesture-gated translator download happens; for 'en': there's
// nothing to pre-download, so welcome.html just confirms and stops).
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== 'install') return;
  chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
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
  const { [PENDING_DOWNLOADS_KEY]: pending, [UI_LANGUAGE_STORAGE_KEY]: uiLanguage } = await chrome.storage.local.get([
    PENDING_DOWNLOADS_KEY,
    UI_LANGUAGE_STORAGE_KEY
  ]);
  const lang = uiLanguage || DEFAULT_UI_LANGUAGE;
  const hasPending = !!(pending && (pending.languageDetector || (pending.sourceLanguages || []).length > 0));
  if (hasPending) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    await chrome.action.setTitle({ title: t('toolbar_title_pending', lang) });
  } else {
    await chrome.action.setBadgeText({ text: '' });
    await chrome.action.setTitle({ title: t('toolbar_title_default', lang) });
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  // P78: also reacts to a uiLanguage change (e.g. mid-session, if ever
  // exposed later) so the toolbar tooltip stays in the right language —
  // setUiLanguage() already calls updateToolbarBadge() directly too, this
  // is a robustness net in case storage is ever written another way.
  if (area === 'local' && (changes[PENDING_DOWNLOADS_KEY] || changes[UI_LANGUAGE_STORAGE_KEY])) {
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

// improvements.txt root cause CC follow-up: the user confirmed this
// hijack sometimes opens a NEW tab rather than redirecting the current
// one. A freshly-opened tab has no prior "safe" page to revert to (or
// its only prior navigation was 'about:blank', the usual popup-then-
// redirect technique to dodge popup blockers) — in that case there's
// nothing legitimate to go back to, so close the tab outright instead
// of reverting it to a blank page and leaving it lingering open.
function revertOrCloseGamblingTab(tabId, currentUrl, sourceLabel) {
  const safeUrl = lastSafeUrlByTab.get(tabId);
  const hasRealSafeUrl = safeUrl && safeUrl !== 'about:blank';
  if (hasRealSafeUrl) {
    console.log(`[background] (${sourceLabel}) reverting tab ${tabId}: ${currentUrl} -> ${safeUrl}`);
    chrome.tabs.update(tabId, { url: safeUrl }).catch((err) => {
      console.warn('[background] could not revert redirected tab:', err);
    });
  } else {
    console.log(`[background] (${sourceLabel}) closing tab ${tabId} with no legitimate prior page: ${currentUrl}`);
    chrome.tabs.remove(tabId).catch((err) => {
      console.warn('[background] could not close redirected tab:', err);
    });
  }
}

// improvements.txt root cause JJ: gemwin.biz (redirects an EXISTING,
// already-registered tab in place) is always caught by onCommitted
// below, but bom88.fashion (spawns a BRAND-NEW tab and immediately
// navigates it) was never even logged — confirmed by direct testing to
// be a true zero (service worker active throughout; a real navigation;
// a console-filter search found nothing). Leading theory: a Chromium-
// level race where a brand-new tab's very first navigation can commit
// before that tab is fully registered in the browser's internal
// extension-API bookkeeping, so onCommitted misses it.
// chrome.webNavigation.onCreatedNavigationTarget is a DIFFERENT event,
// tied to the SOURCE (already-registered) tab's act of opening a new
// one — not to the new tab's own registration — so it should not be
// subject to the same race. Used here to proactively flag freshly-
// created tabs and watch ONLY those tabs via chrome.tabs.onUpdated (a
// different API from webNavigation entirely) — a narrower, purpose-
// built version of the general-purpose safety net (P71) the user
// rejected for being implemented without confirmation first.
const pendingNewTabs = new Map(); // tabId -> Date.now() when flagged
const PENDING_NEW_TAB_WATCH_MS = 10000; // give up watching after this long

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  console.log('[background][JJ-debug] new tab/window created via navigation:', {
    sourceTabId: details.sourceTabId,
    newTabId: details.tabId,
    requestedUrl: details.url
  });
  // The requested URL here is what the page asked to open, which may
  // itself be an ad-tracker link that hasn't yet redirected to the real
  // gambling destination — check it anyway (cheap, and sometimes the
  // first link IS the final URL), but don't rely on it alone: the tab
  // is flagged for watching regardless, in case a further redirect
  // happens after this initial load.
  if (looksLikeGamblingUrl(details.url)) {
    revertOrCloseGamblingTab(details.tabId, details.url, 'webNavigation.onCreatedNavigationTarget');
    return; // already handled, no need to keep watching this tab
  }
  pendingNewTabs.set(details.tabId, Date.now());
});

// Scoped fallback for root cause JJ: only acts on tabs flagged above (via
// onCreatedNavigationTarget), and only within PENDING_NEW_TAB_WATCH_MS of
// being flagged — deliberately NOT a general-purpose listener on every
// tab update (that broader, unscoped approach was P71, reverted at the
// user's request).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!pendingNewTabs.has(tabId)) return;
  if (Date.now() - pendingNewTabs.get(tabId) > PENDING_NEW_TAB_WATCH_MS) {
    pendingNewTabs.delete(tabId);
    return;
  }
  if (!changeInfo.url) return;
  if (!looksLikeGamblingUrl(changeInfo.url)) return;
  pendingNewTabs.delete(tabId); // stop watching — handled below
  revertOrCloseGamblingTab(tabId, changeInfo.url, 'tabs.onUpdated (JJ, flagged new tab)');
});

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

  if (matchesGamblingPattern && hasRedirectQualifier) {
    pendingNewTabs.delete(details.tabId); // JJ: onCommitted itself caught it, the fallback watch isn't needed
    revertOrCloseGamblingTab(details.tabId, details.url, 'webNavigation.onCommitted (gambling)');
    return; // don't record the gambling URL itself as "safe"
  }

  pendingNewTabs.delete(details.tabId); // JJ: onCommitted itself reached this tab, no need for the fallback watch anymore
  lastSafeUrlByTab.set(details.tabId, details.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastSafeUrlByTab.delete(tabId);
  pendingNewTabs.delete(tabId); // JJ — avoid an unbounded leak across long browsing sessions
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

  // P78 (i18n): sent by welcome.html's language picker.
  if (message.type === 'SET_UI_LANGUAGE') {
    setUiLanguage(message.payload && message.payload.language)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  // 2026-09-11 UX fix: welcome.html's English path used to just tell the
  // user "you can close this tab" and leave it open indefinitely — real
  // reported friction. window.close() from within the tab itself is
  // unreliable for a tab chrome.tabs.create() opened (Chrome only allows
  // script-initiated self-close for windows with a script-opener history
  // of exactly one), so welcome.js asks the background script — which
  // always has permission to close any tab — to do it instead.
  // sender.tab is only populated for a message sent from a real tab (not
  // from the toolbar action popup, which isn't one), so this is safely
  // unreachable from anywhere else.
  if (message.type === 'CLOSE_CURRENT_TAB') {
    if (sender.tab && sender.tab.id != null) {
      chrome.tabs.remove(sender.tab.id).catch((err) => console.warn('[background] could not close tab:', err));
    }
    sendResponse({ ok: true });
    return false;
  }
});
