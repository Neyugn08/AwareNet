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

const h1El = document.getElementById('h1');
const introEl = document.getElementById('intro');
const pendingListEl = document.getElementById('pendingList');
const statusEl = document.getElementById('status');
const enableBtn = document.getElementById('enableBtn');

let lang = DEFAULT_UI_LANGUAGE;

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

chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY, (result) => {
  if (result && result[UI_LANGUAGE_STORAGE_KEY]) lang = result[UI_LANGUAGE_STORAGE_KEY];
  h1El.textContent = t('popup_h1', lang);
  introEl.textContent = t('popup_intro', lang);

  renderPendingList().then((pending) => {
    const hasPending = pending.languageDetector || pending.sourceLanguages.length > 0;
    if (!hasPending) {
      statusEl.textContent = t('popup_status_nothing_pending', lang);
    }
  });
});
