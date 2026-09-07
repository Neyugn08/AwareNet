// welcome.js — first-run language picker (opened by background.js's
// chrome.runtime.onInstalled listener, reason === 'install' only).
// Deliberately simple and shown in BOTH languages at once (welcome.html's
// static markup) since no language preference exists yet at this point —
// everything AFTER a choice is made uses i18n.js's t() for the chosen
// language only.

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
      // P78: for Vietnamese, there's a real download to walk the user
      // through (the vi->en translator) — popup.html already handles
      // that whole gesture-gated flow, now language-aware (see popup.js),
      // so hand off to it rather than duplicating that logic here.
      window.location.href = 'popup.html';
      return;
    }
    // English: nothing to pre-download (see background.js's
    // setUiLanguage() — only 'vi' pre-seeds the translator). Confirm and
    // stop here.
    headingEl.textContent = t('welcome_done_heading', lang);
    choicesEl.hidden = true;
    hintEl.hidden = true;
    afterChoiceEl.hidden = false;
    afterChoiceEl.textContent = t('welcome_done_body', lang);
  });
}

chooseViBtn.addEventListener('click', () => chooseLanguage('vi'));
chooseEnBtn.addEventListener('click', () => chooseLanguage('en'));
