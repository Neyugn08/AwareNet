// popup.js — the one place in this extension that ever has a real user
// gesture available. offscreen.js can detect that a translation model
// isn't downloaded yet, but it can't trigger the download itself (no
// gesture); it records what's needed in chrome.storage.local instead (see
// PENDING_DOWNLOADS_KEY in offscreen.js), and this popup reads that list
// and does the actual downloading on click. Runs as a normal extension
// page under the same chrome-extension:// origin as the offscreen
// document, so a model downloaded here is available there right away.

const PENDING_DOWNLOADS_KEY = 'pendingTranslationDownloads';
const EMPTY_PENDING = { languageDetector: false, sourceLanguages: [] };

const pendingListEl = document.getElementById('pendingList');
const statusEl = document.getElementById('status');
const enableBtn = document.getElementById('enableBtn');

function languageName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code;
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
  if (pending.languageDetector) items.push('Language detection');
  pending.sourceLanguages.forEach((lang) => items.push(`${languageName(lang)} → English`));

  if (items.length === 0) {
    pendingListEl.innerHTML = '';
    enableBtn.textContent = 'Enable on-device translation';
  } else {
    pendingListEl.innerHTML =
      "<p>Needed for pages you've visited recently:</p><ul>" +
      items.map((item) => `<li>${item}</li>`).join('') +
      '</ul>';
    enableBtn.textContent = `Enable (${items.length})`;
  }
  return pending;
}

async function enableAll() {
  if (typeof self.LanguageDetector === 'undefined' || typeof self.Translator === 'undefined') {
    statusEl.textContent =
      "This version of Chrome doesn't support the built-in translation API — the extension will keep using its local fallback model instead.";
    enableBtn.disabled = true;
    return;
  }

  enableBtn.disabled = true;
  const pending = await getPending();

  try {
    statusEl.textContent = 'Checking language detector…';
    await self.LanguageDetector.create({
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          statusEl.textContent = `Language detector: ${Math.floor(e.loaded * 100)}%`;
        });
      }
    });
    const afterDetector = await getPending();
    await chrome.storage.local.set({
      [PENDING_DOWNLOADS_KEY]: { ...afterDetector, languageDetector: false }
    });

    for (const lang of pending.sourceLanguages) {
      const label = `${languageName(lang)} → English`;
      statusEl.textContent = `Checking ${label} translator…`;
      await self.Translator.create({
        sourceLanguage: lang,
        targetLanguage: 'en',
        monitor(m) {
          m.addEventListener('downloadprogress', (e) => {
            statusEl.textContent = `${label}: ${Math.floor(e.loaded * 100)}%`;
          });
        }
      });
      const current = await getPending();
      await chrome.storage.local.set({
        [PENDING_DOWNLOADS_KEY]: {
          ...current,
          sourceLanguages: current.sourceLanguages.filter((l) => l !== lang)
        }
      });
    }

    statusEl.textContent = '✓ Ready. Reload any open tabs to use on-device translation.';
  } catch (err) {
    statusEl.textContent = `Could not enable translation: ${err && err.message ? err.message : err}`;
  } finally {
    enableBtn.disabled = false;
    renderPendingList();
  }
}

enableBtn.addEventListener('click', enableAll);

renderPendingList().then((pending) => {
  const hasPending = pending.languageDetector || pending.sourceLanguages.length > 0;
  if (!hasPending) {
    statusEl.textContent =
      'No pending downloads right now. Click Enable any time to warm up the language detector, or visit a non-English page first so the extension knows which language to prepare.';
  }
});
