// welcome.js — first-run language picker (background.js opens it on install only). Shown in both
// languages (static markup) since no preference exists yet; after a choice everything uses t().

const chooseViBtn = document.getElementById('chooseVi');
const chooseEnBtn = document.getElementById('chooseEn');
const headingEl = document.querySelector('h1');
const choicesEl = document.querySelector('.choices');
const hintEl = document.getElementById('hint');
const afterChoiceEl = document.getElementById('afterChoice');

function chooseLanguage(lang) {
  chooseViBtn.disabled = true;
  chooseEnBtn.disabled = true;
  chrome.runtime.sendMessage({ target: 'background', type: 'SET_UI_LANGUAGE', payload: { language: lang } }, () => {
    if (lang === 'vi') {
      // Vietnamese: hand off to popup.html, which runs the gesture-gated vi->en translator download.
      // (P78)
      window.location.href = 'popup.html';
      return;
    }
    // English: nothing to pre-download (only 'vi' pre-seeds the translator). Confirm, then auto-close
    // after a beat (P101) — via the background, because window.close() is unreliable for this tab.
    headingEl.textContent = t('welcome_done_heading', lang);
    choicesEl.hidden = true;
    hintEl.hidden = true;
    afterChoiceEl.hidden = false;
    afterChoiceEl.textContent = t('welcome_done_body', lang);
    setTimeout(() => {
      chrome.runtime.sendMessage({ target: 'background', type: 'CLOSE_CURRENT_TAB' });
    }, 1200);
  });
}

chooseViBtn.addEventListener('click', () => chooseLanguage('vi'));
chooseEnBtn.addEventListener('click', () => chooseLanguage('en'));
