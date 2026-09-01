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
