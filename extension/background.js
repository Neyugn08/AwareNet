// background.js — MV3 service worker. Ensures the offscreen document exists, brokers storage writes
// the offscreen document cannot make, writes the exposure log for content.js (P153), owns the toolbar badge and first-run welcome page, reverts
// gambling tab hijacks, and answers iframe -> top-frame messages. It does NOT relay classification:
// a service worker can be recycled mid-await and model inference outlives its idle window, so
// content.js talks to the offscreen document directly.

// Shares i18n.js (no bundler): UI_LANGUAGE_STORAGE_KEY, DEFAULT_UI_LANGUAGE, t(), STRINGS.
// exposure-log.js: EXPOSURE_LOG_STORAGE_KEY, applyExposure() (P153).
// gambling-host.js: looksLikeGamblingUrl() (P150).
importScripts('i18n.js', 'exposure-log.js', 'gambling-host.js');

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
let creatingOffscreenDocument = null;

// Built-in-translation model downloads still awaiting a user gesture (read by popup.js).
// offscreen.js cannot write chrome.storage.local (offscreen documents lack it), so it relays
// through this worker.
const PENDING_DOWNLOADS_KEY = 'pendingTranslationDownloads';
const TRANSLATION_PANEL_DISMISSED_KEY = 'translationPanelDismissed'; // must match popup.js (P121)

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

// UI display language, chosen once on first install via welcome.html. Older installs default to
// DEFAULT_UI_LANGUAGE ('vi', the original behavior). (P78)
async function setUiLanguage(language) {
  const lang = language === 'en' ? 'en' : 'vi';
  await chrome.storage.local.set({ [UI_LANGUAGE_STORAGE_KEY]: lang });
  // Pre-seed the vi->en translator (+ detector) only for Vietnamese users; English users are
  // prompted on demand.
  if (lang === 'vi') {
    await markTranslationPending({ languageDetector: true, sourceLanguage: 'vi' });
  }
  await updateToolbarBadge(); // refresh the tooltip text for the new language immediately
}

// First install only (not dev reloads): open the bilingual welcome page, which redirects to the
// popup where the gesture-gated translator download happens. (P78)
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== 'install') return;
  chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
});

// Toolbar "!" while a translation download is pending (P39, root cause O). Reacts to storage
// changes, so it is correct whoever wrote them.
async function updateToolbarBadge() {
  const {
    [PENDING_DOWNLOADS_KEY]: pending,
    [UI_LANGUAGE_STORAGE_KEY]: uiLanguage,
    [TRANSLATION_PANEL_DISMISSED_KEY]: panelDismissed
  } = await chrome.storage.local.get([PENDING_DOWNLOADS_KEY, UI_LANGUAGE_STORAGE_KEY, TRANSLATION_PANEL_DISMISSED_KEY]);
  const lang = uiLanguage || DEFAULT_UI_LANGUAGE;
  // No "!" while the user has hidden the translation panel. (P121)
  const hasPending =
    !panelDismissed && !!(pending && (pending.languageDetector || (pending.sourceLanguages || []).length > 0));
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
  // Also reacts to uiLanguage changes so the tooltip stays in the right language.
  if (area === 'local' && (changes[PENDING_DOWNLOADS_KEY] || changes[UI_LANGUAGE_STORAGE_KEY] || changes[TRANSLATION_PANEL_DISMISSED_KEY])) {
    updateToolbarBadge().catch((err) => console.warn('[background] could not update toolbar badge:', err));
  }
});
// The service worker can restart at any time: re-check on every start.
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

// Click-anywhere hijacks (P58c/P62, root cause CC): a real capture was transitionType 'link' with
// a 'server_redirect' qualifier and utm_medium=popunder — a full-page overlay <a href> to an
// ad-network URL that HTTP-redirects to the gambling site, not a JS click handler. Detection
// therefore keys on redirect qualifiers (see onCommitted below).
// looksLikeGamblingUrl() comes from gambling-host.js (P150): HOSTNAME only, keyword/known-domain
// evidence, weak brand shapes only on uncommon TLDs. It replaced a hostname+path regex that matched
// ordinary words and versions (a new-tab link to /wiki/Poker or apple.com/iphone15 was closed) and
// missed 74% of known operator hosts. Evaluation: training/hijack_eval/.

// Per tab: the last committed main-frame URL that did not look like a gambling redirect — the
// revert target (goBack() is unreliable after script-driven redirects). Mirrored to
// chrome.storage.session (P136): this service worker is shut down after ~30 s idle, which emptied
// an in-memory-only map, so a hijack in a tab the user had been reading for a while found no safe
// URL and CLOSED the tab instead of reverting it. The map is a cache in front of the session copy.
const lastSafeUrlByTab = new Map();
const SAFE_URL_SESSION_KEY_PREFIX = 'lastSafeUrl:';

function rememberSafeUrl(tabId, url) {
  lastSafeUrlByTab.set(tabId, url);
  chrome.storage.session
    .set({ [SAFE_URL_SESSION_KEY_PREFIX + tabId]: url })
    .catch((err) => console.warn('[background] could not persist safe URL:', err));
}

async function getSafeUrl(tabId) {
  if (lastSafeUrlByTab.has(tabId)) return lastSafeUrlByTab.get(tabId);
  const key = SAFE_URL_SESSION_KEY_PREFIX + tabId;
  try {
    const { [key]: url } = await chrome.storage.session.get(key);
    if (url) lastSafeUrlByTab.set(tabId, url);
    return url;
  } catch (err) {
    console.warn('[background] could not read persisted safe URL:', err);
    return undefined;
  }
}

function forgetSafeUrl(tabId) {
  lastSafeUrlByTab.delete(tabId);
  chrome.storage.session.remove(SAFE_URL_SESSION_KEY_PREFIX + tabId).catch(() => {});
}

// The hijack sometimes opens a NEW tab, which has no legitimate prior page (or only about:blank):
// close it instead of reverting to a blank page. (P60)
async function revertOrCloseGamblingTab(tabId, currentUrl, sourceLabel) {
  const safeUrl = await getSafeUrl(tabId);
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

// Root cause JJ: a brand-new tab's first navigation can commit before the tab is registered, so
// onCommitted misses it (bom88.fashion was never logged). onCreatedNavigationTarget is tied to the
// already-registered SOURCE tab, so it flags fresh tabs and a chrome.tabs.onUpdated listener
// watches ONLY those (P72) — a scoped version of the general safety net (P71) the user rejected.
const pendingNewTabs = new Map(); // tabId -> Date.now() when flagged
const PENDING_NEW_TAB_WATCH_MS = 10000; // give up watching after this long

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  console.log('[background][JJ-debug] new tab/window created via navigation:', {
    sourceTabId: details.sourceTabId,
    newTabId: details.tabId,
    requestedUrl: details.url
  });
  // The requested URL may itself be a tracker link that has not redirected yet: check it anyway,
  // and watch the tab regardless.
  if (looksLikeGamblingUrl(details.url)) {
    revertOrCloseGamblingTab(details.tabId, details.url, 'webNavigation.onCreatedNavigationTarget');
    return; // already handled, no need to keep watching this tab
  }
  pendingNewTabs.set(details.tabId, Date.now());
});

// Scoped fallback for root cause JJ: flagged tabs only, within PENDING_NEW_TAB_WATCH_MS.
// Deliberately not a general listener (P71, reverted).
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
  // Trigger = client_redirect OR server_redirect (P62). A plain 'link' click with no redirect is
  // left alone (the clicked href was the visible destination). Accepted trade-off: a deliberate click
  // on a sponsored link routed through an affiliate redirect to a gambling-pattern domain is also
  // reverted — indistinguishable using only webNavigation metadata.
  const hasRedirectQualifier = qualifiers.includes('client_redirect') || qualifiers.includes('server_redirect');
  const matchesGamblingPattern = looksLikeGamblingUrl(details.url);
  // Diagnostic logging, kept because hijack timing is hard to reproduce.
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
  rememberSafeUrl(details.tabId, details.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetSafeUrl(tabId);
  pendingNewTabs.delete(tabId); // JJ — avoid an unbounded leak across long browsing sessions
  chrome.storage.session.remove(FLAGGED_VISIT_SESSION_KEY_PREFIX + tabId).catch(() => {}); // P152: a new tab is a new visit anyway
});

// Exposure log writes from content.js (P153). Done here, not in the page, because the page's two
// async storage hops did not finish when a tab closed or reloaded (the pagehide flush was lost);
// this worker outlives the page. One chain for ALL tabs, so concurrent tabs no longer race the
// read-modify-write. Resolves to {counted, originLog}; content.js logs the shadow risk score from
// originLog (also when a visit is deduped, so the log appears at once).
//
// P152 visit dedupe, here since R117: 'flagged' with dedupe:true counts at most once per tab + host
// per FLAGGED_VISIT_DEDUPE_MS, measured from the last COUNTED visit (reloads, back/forward and SPA
// routes of that host in that tab are one visit). The timestamps live in chrome.storage.session
// (survives worker shutdown; cleared with the browser session and when the extension is removed,
// reloaded or updated) and are written in the same chain step as the count, so they cannot
// disagree with the log. R116 kept them in the PAGE's sessionStorage, which outlives the extension:
// after a reinstall (fresh, empty log) a tab that had counted the site under the old install was
// still "already counted" and showed 0 flagged visits for up to 30 min (live test, 2026-10-01).
const FLAGGED_VISIT_DEDUPE_MS = 30 * 60 * 1000; // user decision (P152)
const FLAGGED_VISIT_SESSION_KEY_PREFIX = 'flaggedVisitCountedAt:'; // + tabId -> {hostname: ms}
let exposureWriteChain = Promise.resolve();
function recordExposure({ hostname, kind, count, dedupe } = {}, tabId) {
  const run = async () => {
    if (typeof hostname !== 'string' || !hostname) throw new Error('RECORD_EXPOSURE: bad hostname');
    if (!['flagged', 'adsRemoved', 'flaggedVisibleMs'].includes(kind)) throw new Error(`RECORD_EXPOSURE: bad kind ${kind}`);
    if (!(typeof count === 'number' && count > 0)) throw new Error('RECORD_EXPOSURE: bad count');
    const now = Date.now();
    const { [EXPOSURE_LOG_STORAGE_KEY]: log = {} } = await chrome.storage.local.get(EXPOSURE_LOG_STORAGE_KEY);
    // No tab (should not happen for a content script): count, as without dedupe.
    const visitKey = kind === 'flagged' && dedupe && typeof tabId === 'number' ? FLAGGED_VISIT_SESSION_KEY_PREFIX + tabId : null;
    if (visitKey) {
      const { [visitKey]: visits = {} } = await chrome.storage.session.get(visitKey);
      const last = visits[hostname];
      if (typeof last === 'number' && now >= last && now - last < FLAGGED_VISIT_DEDUPE_MS) {
        return { counted: false, originLog: log[hostname] || {} };
      }
      await chrome.storage.session.set({ [visitKey]: { ...visits, [hostname]: now } });
    }
    const originLog = applyExposure(log, hostname, kind, count, now);
    try {
      await chrome.storage.local.set({ [EXPOSURE_LOG_STORAGE_KEY]: { ...log, [hostname]: originLog } });
    } catch (err) {
      // Undo the visit mark so the next load can count it (the count did not land).
      if (visitKey) {
        const { [visitKey]: visits = {} } = await chrome.storage.session.get(visitKey);
        delete visits[hostname];
        await chrome.storage.session.set({ [visitKey]: visits });
      }
      throw err;
    }
    return { counted: true, originLog };
  };
  const result = exposureWriteChain.then(run);
  exposureWriteChain = result.catch(() => {}); // a failed write must not stall the next one
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'background') return;

  if (message.type === 'ENSURE_OFFSCREEN') {
    ensureOffscreenDocument()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true; // fast operation, safe to keep the channel open for
  }

  if (message.type === 'RECORD_EXPOSURE') {
    recordExposure(message.payload || {}, sender.tab && sender.tab.id)
      .then(({ counted, originLog }) => sendResponse({ ok: true, counted, originLog }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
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

  // welcome.html's English path closes itself via the background: window.close() is unreliable for
  // a tab opened by chrome.tabs.create() (P101). sender.tab exists only for real tabs, so this is
  // unreachable from the popup.
  if (message.type === 'CLOSE_CURRENT_TAB') {
    if (sender.tab && sender.tab.id != null) {
      chrome.tabs.remove(sender.tab.id).catch((err) => console.warn('[background] could not close tab:', err));
    }
    sendResponse({ ok: true });
    return false;
  }

  // Iframe -> top-tab identity (P119): an iframe cannot read the top page's title/hostname
  // (cross-origin), but canvas-game path 2 needs them. sender.tab is the TOP tab whichever frame sent
  // the message; url/title come with the existing <all_urls> permission (no "tabs" permission),
  // width/height are approximate. Stateless.
  if (message.type === 'GET_TAB_IDENTITY') {
    const tab = sender.tab;
    if (!tab) {
      sendResponse({ ok: false });
      return false;
    }
    sendResponse({ ok: true, url: tab.url || '', title: tab.title || '', width: tab.width || 0, height: tab.height || 0 });
    return false;
  }

  // Iframe -> top badge relay (P120): forwards to frame 0 (chrome.tabs.sendMessage needs no "tabs"
  // permission) and reports whether the top took it, so the iframe can fall back to its own badge.
  // Stateless.
  if (message.type === 'RELAY_CANVAS_GAME') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId === undefined || !sender.frameId) {
      sendResponse({ handled: false });
      return false;
    }
    chrome.tabs.sendMessage(
      tabId,
      { target: 'top-frame', type: 'CANVAS_GAME_FROM_IFRAME', op: message.op, frameId: sender.frameId, signals: message.signals },
      { frameId: 0 },
      (response) => {
        sendResponse({ handled: !chrome.runtime.lastError && !!response && response.handled === true });
      }
    );
    return true; // async response
  }
});
