// popup.js — the one place in this extension that ever has a real user
// gesture available. offscreen.js can detect that a translation model
// isn't downloaded yet, but it can't trigger the download itself (no
// gesture); it records what's needed in chrome.storage.local instead (see
// PENDING_DOWNLOADS_KEY in offscreen.js), and this popup reads that list
// and does the actual downloading on click. Runs as a normal extension
// page under the same chrome-extension:// origin as the offscreen
// document, so a model downloaded here is available there right away.
//
// P78 (i18n): all visible text now goes through i18n.js's t(), keyed by
// the user's chosen uiLanguage (chrome.storage.local) — previously this
// entire page was hardcoded Vietnamese. lang defaults to
// DEFAULT_UI_LANGUAGE while storage loads, same fallback content.js and
// background.js use.

const PENDING_DOWNLOADS_KEY = 'pendingTranslationDownloads';
const EMPTY_PENDING = { languageDetector: false, sourceLanguages: [] };
// P96/P97: must match content.js's constants of the same name.
const EXPOSURE_LOG_STORAGE_KEY = 'exposureLog';
const WHITELIST_STORAGE_KEY = 'whitelistedOrigins';
const EXPOSURE_LIST_MAX_ROWS = 10; // keeps this fixed-width popup from growing unbounded on a long-lived install

const translationSectionEl = document.getElementById('translationSection');
const h1El = document.getElementById('h1');
const introEl = document.getElementById('intro');
const pendingListEl = document.getElementById('pendingList');
const statusEl = document.getElementById('status');
const enableBtn = document.getElementById('enableBtn');
const exposureHeadingEl = document.getElementById('exposureHeading');
const exposureListEl = document.getElementById('exposureList');
const dismissedHeadingEl = document.getElementById('dismissedHeading');
const dismissedListEl = document.getElementById('dismissedList');

let lang = DEFAULT_UI_LANGUAGE;

// 2026-09-11 UX fix: the fixed 40px top body margin used to apply
// unconditionally — meant for the rare case of popup.html opened as a
// real, full BROWSER TAB (welcome.html's Vietnamese path redirects here),
// so content isn't pinned to the corner of a wide viewport. In the much
// more common real-toolbar-popup case it just showed up as unexplained
// blank space. chrome.tabs.getCurrent() resolves to a real Tab only when
// this document IS a tab — the toolbar popup isn't one, so this reliably
// tells the two contexts apart without guessing from window size.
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

async function enableAll() {
  if (typeof self.LanguageDetector === 'undefined' || typeof self.Translator === 'undefined') {
    // improvements.txt root cause O: the local fallback model this used
    // to point to was removed — a browser without the built-in API now
    // simply can't translate at all (see offscreen.js's translateIfNeeded()),
    // not "will use something else instead."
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

// P96: sums one origin's per-day counts (see content.js's recordExposure())
// into a single total for display — this popup shows totals, not a day-
// by-day breakdown, to stay small and simple (see improvements.txt P96).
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
  // Built as DOM nodes (2026-09-11 redesign), not one long sentence per
  // row — a hostname + two small stat "pills" reads faster at a glance
  // than "{hostname}: N flagged, M removed" did.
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

// P97: lists dismissed origins with a per-row undo — the only management
// surface this feature has (see content.js's dismissCurrentOrigin()).
async function renderDismissedList() {
  dismissedHeadingEl.textContent = t('popup_dismissed_heading', lang);
  const { [WHITELIST_STORAGE_KEY]: list } = await chrome.storage.local.get(WHITELIST_STORAGE_KEY);
  const hostnames = Object.keys(list || {});

  if (hostnames.length === 0) {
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
}

chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY, (result) => {
  if (result && result[UI_LANGUAGE_STORAGE_KEY]) lang = result[UI_LANGUAGE_STORAGE_KEY];

  // 2026-09-11 UX fix: the whole "on-device translation" section (heading,
  // explanation, pending list, Enable button) used to render unconditionally
  // — including the "Nothing pending right now..." message, which is the
  // common case for most opens (nothing to do, just noise). Now it only
  // shows at all when there's something ACTUALLY pending, decided once
  // here at popup-open time. Deliberately NOT re-hidden later if pending
  // drops to zero mid-session (e.g. right after a successful Enable click)
  // — see enableAll()'s own renderPendingList() call — so the user still
  // gets to see the "✓ Ready..." result of their own action instead of it
  // vanishing out from under them.
  // 2026-09-11 UX fix: each of these 3 sections is independent and
  // already isolated from the others (an async function's own throw
  // becomes a rejected promise, not a synchronous one that could stop
  // the others from running) — .catch() here is just so a genuine bug in
  // one section logs clearly instead of surfacing as a silent unhandled-
  // rejection warning, rather than one broken section leaving the whole
  // popup looking dead.
  renderPendingList()
    .then((pending) => {
      const hasPending = pending.languageDetector || pending.sourceLanguages.length > 0;
      if (hasPending) {
        translationSectionEl.hidden = false;
        h1El.textContent = t('popup_h1', lang);
        introEl.textContent = t('popup_intro', lang);
      }
    })
    .catch((err) => console.warn('[popup] could not render pending translation list:', err));
  renderExposureLog().catch((err) => console.warn('[popup] could not render exposure log:', err));
  renderDismissedList().catch((err) => console.warn('[popup] could not render dismissed list:', err));
});
