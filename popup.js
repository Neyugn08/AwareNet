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
    return new Intl.DisplayNames(['vi'], { type: 'language' }).of(code) || code;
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
  if (pending.languageDetector) items.push('Nhận diện ngôn ngữ');
  pending.sourceLanguages.forEach((lang) => items.push(`${languageName(lang)} → Tiếng Anh`));

  if (items.length === 0) {
    pendingListEl.innerHTML = '';
    enableBtn.textContent = 'Bật dịch trên thiết bị';
  } else {
    pendingListEl.innerHTML =
      '<p>Cần thiết cho các trang bạn vừa truy cập:</p><ul>' +
      items.map((item) => `<li>${item}</li>`).join('') +
      '</ul>';
    enableBtn.textContent = `Bật (${items.length})`;
  }
  return pending;
}

async function enableAll() {
  if (typeof self.LanguageDetector === 'undefined' || typeof self.Translator === 'undefined') {
    // improvements.txt root cause O: the local fallback model this used
    // to point to was removed — a browser without the built-in API now
    // simply can't translate at all (see offscreen.js's translateIfNeeded()),
    // not "will use something else instead."
    statusEl.textContent =
      'Phiên bản Chrome này không hỗ trợ API dịch tích hợp — tiện ích sẽ không thể kiểm tra các trang không phải tiếng Anh cho đến khi bạn cập nhật Chrome.';
    enableBtn.disabled = true;
    return;
  }

  enableBtn.disabled = true;
  const pending = await getPending();

  try {
    statusEl.textContent = 'Đang kiểm tra bộ nhận diện ngôn ngữ…';
    await self.LanguageDetector.create({
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          statusEl.textContent = `Bộ nhận diện ngôn ngữ: ${Math.floor(e.loaded * 100)}%`;
        });
      }
    });
    const afterDetector = await getPending();
    await chrome.storage.local.set({
      [PENDING_DOWNLOADS_KEY]: { ...afterDetector, languageDetector: false }
    });

    for (const lang of pending.sourceLanguages) {
      const label = `${languageName(lang)} → Tiếng Anh`;
      statusEl.textContent = `Đang kiểm tra bộ dịch ${label}…`;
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

    statusEl.textContent = '✓ Đã sẵn sàng. Tải lại các tab đang mở để sử dụng tính năng dịch trên thiết bị.';
  } catch (err) {
    statusEl.textContent = `Không thể bật dịch: ${err && err.message ? err.message : err}`;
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
      'Hiện chưa có gì cần tải. Bạn có thể nhấn Bật bất cứ lúc nào để chuẩn bị sẵn bộ nhận diện ngôn ngữ, hoặc ghé một trang không phải tiếng Anh trước để tiện ích biết cần chuẩn bị ngôn ngữ nào.';
  }
});
