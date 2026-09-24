// popup.js — toolbar popup; the one place with a real user gesture. offscreen.js can detect a
// missing translation model but cannot download it (no gesture): it records what is needed
// (PENDING_DOWNLOADS_KEY, written via background.js) and this popup downloads on click. Same
// chrome-extension:// origin as the offscreen document, so a model downloaded here is usable there
// at once. All text goes through i18n.js t(); lang defaults to DEFAULT_UI_LANGUAGE while storage
// loads.

const PENDING_DOWNLOADS_KEY = 'pendingTranslationDownloads';
const EMPTY_PENDING = { languageDetector: false, sourceLanguages: [] };
// Must match content.js's constants (P96, P97).
const TRANSLATION_PANEL_DISMISSED_KEY = 'translationPanelDismissed'; // must match background.js (P121)
const EXPOSURE_LOG_STORAGE_KEY = 'exposureLog';
const WHITELIST_STORAGE_KEY = 'whitelistedOrigins';
const EXPOSURE_LIST_MAX_ROWS = 10; // keeps this fixed-width popup from growing unbounded on a long-lived install

const translationSectionEl = document.getElementById('translationSection');
const h1El = document.getElementById('h1');
const introEl = document.getElementById('intro');
const pendingListEl = document.getElementById('pendingList');
const panelDismissBtn = document.getElementById('panelDismiss');
const statusEl = document.getElementById('status');
const enableBtn = document.getElementById('enableBtn');
const exposureHeadingEl = document.getElementById('exposureHeading');
const exposureListEl = document.getElementById('exposureList');
const dismissedHeadingEl = document.getElementById('dismissedHeading');
const dismissedListEl = document.getElementById('dismissedList');

let lang = DEFAULT_UI_LANGUAGE;

// The 40px top margin applies only when popup.html is opened as a real browser TAB (welcome.html's
// Vietnamese path redirects here); chrome.tabs.getCurrent() resolves only in a tab. (P105)
try {
  chrome.tabs.getCurrent((tab) => {
    if (tab) document.body.classList.add('as-tab');
  });
} catch (err) {
  console.warn('[popup] could not determine tab context (non-fatal):', err);
}

function languageName(code, forLang) {
  try {
    return new Intl.DisplayNames([forLang], { type: 'language' }).of(code) || code;
  } catch {
    return code;
  }
}

async function getPending() {
  const { [PENDING_DOWNLOADS_KEY]: pending } = await chrome.storage.local.get(PENDING_DOWNLOADS_KEY);
  return pending || EMPTY_PENDING;
}

async function renderPendingList() {
  const pending = await getPending();
  const items = [];
  if (pending.languageDetector) items.push(t('popup_item_lang_detector', lang));
  pending.sourceLanguages.forEach((code) =>
    items.push(t('popup_item_translator', lang, { lang: languageName(code, lang) }))
  );

  if (items.length === 0) {
    pendingListEl.innerHTML = '';
    enableBtn.textContent = t('popup_btn_enable_default', lang);
  } else {
    pendingListEl.innerHTML =
      `<p>${t('popup_pending_intro', lang)}</p><ul>` + items.map((item) => `<li>${item}</li>`).join('') + '</ul>';
    enableBtn.textContent = t('popup_btn_enable_count', lang, { count: items.length });
  }
  return pending;
}

// The detector can misjudge short/mixed text (Czech/Turkish on an English or Vietnamese page), so
// the whole panel can be hidden with its x. Persisted, undoable from the Dismissed section;
// background.js also drops the toolbar "!" while hidden. (P121)
async function showTranslationPanelIfNeeded() {
  const { [TRANSLATION_PANEL_DISMISSED_KEY]: dismissed } = await chrome.storage.local.get(TRANSLATION_PANEL_DISMISSED_KEY);
  const pending = await renderPendingList();
  const hasPending = pending.languageDetector || pending.sourceLanguages.length > 0;
  if (hasPending && !dismissed) {
    translationSectionEl.hidden = false;
    h1El.textContent = t('popup_h1', lang);
    introEl.textContent = t('popup_intro', lang);
    panelDismissBtn.title = t('popup_panel_dismiss', lang);
    panelDismissBtn.setAttribute('aria-label', panelDismissBtn.title);
  }
}

panelDismissBtn.addEventListener('click', async () => {
  await chrome.storage.local.set({ [TRANSLATION_PANEL_DISMISSED_KEY]: true });
  translationSectionEl.hidden = true;
  statusEl.textContent = '';
  renderDismissedList();
});

async function enableAll() {
  if (typeof self.LanguageDetector === 'undefined' || typeof self.Translator === 'undefined') {
    // No built-in API: this browser cannot translate at all (there is no local fallback — root
    // cause O).
    statusEl.textContent = t('popup_status_unsupported', lang);
    enableBtn.disabled = true;
    return;
  }

  enableBtn.disabled = true;
  const pending = await getPending();

  try {
    statusEl.textContent = t('popup_status_checking_detector', lang);
    await self.LanguageDetector.create({
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          statusEl.textContent = t('popup_status_detector_progress', lang, { pct: Math.floor(e.loaded * 100) });
        });
      }
    });
    const afterDetector = await getPending();
    await chrome.storage.local.set({
      [PENDING_DOWNLOADS_KEY]: { ...afterDetector, languageDetector: false }
    });

    for (const code of pending.sourceLanguages) {
      const label = t('popup_item_translator', lang, { lang: languageName(code, lang) });
      statusEl.textContent = t('popup_status_checking_translator', lang, { label });
      await self.Translator.create({
        sourceLanguage: code,
        targetLanguage: 'en',
        monitor(m) {
          m.addEventListener('downloadprogress', (e) => {
            statusEl.textContent = t('popup_status_translator_progress', lang, { label, pct: Math.floor(e.loaded * 100) });
          });
        }
      });
      const current = await getPending();
      await chrome.storage.local.set({
        [PENDING_DOWNLOADS_KEY]: {
          ...current,
          sourceLanguages: current.sourceLanguages.filter((l) => l !== code)
        }
      });
    }

    statusEl.textContent = t('popup_status_done', lang);
  } catch (err) {
    statusEl.textContent = t('popup_status_error', lang, { err: err && err.message ? err.message : String(err) });
  } finally {
    enableBtn.disabled = false;
    renderPendingList();
  }
}

enableBtn.addEventListener('click', enableAll);

// Sums one origin's per-day counts; the popup shows totals only. (P96)
function sumExposure(originLog) {
  let flagged = 0;
  let adsRemoved = 0;
  for (const day of Object.values(originLog || {})) {
    flagged += day.flagged || 0;
    adsRemoved += day.adsRemoved || 0;
  }
  return { flagged, adsRemoved };
}

async function renderExposureLog() {
  exposureHeadingEl.textContent = t('popup_exposure_heading', lang);
  const { [EXPOSURE_LOG_STORAGE_KEY]: log } = await chrome.storage.local.get(EXPOSURE_LOG_STORAGE_KEY);
  const rows = Object.keys(log || {})
    .map((hostname) => ({ hostname, ...sumExposure(log[hostname]) }))
    .filter((row) => row.flagged > 0 || row.adsRemoved > 0)
    .sort((a, b) => b.flagged + b.adsRemoved - (a.flagged + a.adsRemoved))
    .slice(0, EXPOSURE_LIST_MAX_ROWS);

  exposureListEl.innerHTML = '';
  if (rows.length === 0) {
    exposureListEl.textContent = t('popup_exposure_empty', lang);
    exposureListEl.className = 'emptyNote';
    return;
  }
  exposureListEl.className = '';
  // DOM nodes, not a sentence: a hostname plus small stat pills reads faster.
  rows.forEach((row) => {
    const rowEl = document.createElement('div');
    rowEl.className = 'exposureRow';

    const site = document.createElement('span');
    site.className = 'site';
    site.textContent = row.hostname;

    const stats = document.createElement('span');
    stats.className = 'stats';
    if (row.flagged > 0) {
      const flaggedStat = document.createElement('span');
      flaggedStat.className = 'stat stat-flagged';
      flaggedStat.textContent = t('popup_exposure_flagged_stat', lang, { count: row.flagged });
      stats.appendChild(flaggedStat);
    }
    if (row.adsRemoved > 0) {
      const adsStat = document.createElement('span');
      adsStat.className = 'stat stat-ads';
      adsStat.textContent = t('popup_exposure_ads_stat', lang, { count: row.adsRemoved });
      stats.appendChild(adsStat);
    }

    rowEl.appendChild(site);
    rowEl.appendChild(stats);
    exposureListEl.appendChild(rowEl);
  });
}

// Dismissed origins with a per-row undo — the only management surface for the per-origin
// dismiss. (P97)
async function renderDismissedList() {
  dismissedHeadingEl.textContent = t('popup_dismissed_heading', lang);
  const { [WHITELIST_STORAGE_KEY]: list, [TRANSLATION_PANEL_DISMISSED_KEY]: panelDismissed } =
    await chrome.storage.local.get([WHITELIST_STORAGE_KEY, TRANSLATION_PANEL_DISMISSED_KEY]);
  const hostnames = Object.keys(list || {});

  if (hostnames.length === 0 && !panelDismissed) {
    dismissedListEl.textContent = t('popup_dismissed_empty', lang);
    dismissedListEl.className = 'emptyNote';
    return;
  }
  dismissedListEl.className = '';
  dismissedListEl.innerHTML = '';
  hostnames.forEach((hostname) => {
    const row = document.createElement('div');
    row.className = 'dismissedRow';

    const label = document.createElement('span');
    label.textContent = hostname;

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'undoBtn';
    undoBtn.textContent = t('popup_dismissed_undo', lang);
    undoBtn.addEventListener('click', async () => {
      const { [WHITELIST_STORAGE_KEY]: current } = await chrome.storage.local.get(WHITELIST_STORAGE_KEY);
      const updated = { ...(current || {}) };
      delete updated[hostname];
      await chrome.storage.local.set({ [WHITELIST_STORAGE_KEY]: updated });
      renderDismissedList();
    });

    row.appendChild(label);
    row.appendChild(undoBtn);
    dismissedListEl.appendChild(row);
  });

  // P121: the hidden on-device-translation panel
  if (panelDismissed) {
    const row = document.createElement('div');
    row.className = 'dismissedRow';
    const label = document.createElement('span');
    label.textContent = t('popup_dismissed_translation_row', lang);
    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'undoBtn';
    undoBtn.textContent = t('popup_dismissed_translation_undo', lang);
    undoBtn.addEventListener('click', async () => {
      await chrome.storage.local.remove(TRANSLATION_PANEL_DISMISSED_KEY);
      await showTranslationPanelIfNeeded();
      renderDismissedList();
    });
    row.appendChild(label);
    row.appendChild(undoBtn);
    dismissedListEl.appendChild(row);
  }
}

chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY, (result) => {
  if (result && result[UI_LANGUAGE_STORAGE_KEY]) lang = result[UI_LANGUAGE_STORAGE_KEY];

  // The translation panel shows only when something is actually pending, decided once at open
  // (P102); it is not re-hidden later, so the user still sees the "Ready" result of their own Enable
  // click. The three sections are independent; .catch() only makes a bug in one log clearly instead
  // of leaving the popup looking dead.
  showTranslationPanelIfNeeded().catch((err) => console.warn('[popup] could not render pending translation list:', err));
  renderExposureLog().catch((err) => console.warn('[popup] could not render exposure log:', err));
  renderDismissedList().catch((err) => console.warn('[popup] could not render dismissed list:', err));
});
