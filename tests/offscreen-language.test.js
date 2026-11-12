// offscreen.js looksNonEnglish() (R144): only a non-ASCII letter or combining mark sends a segment to
// translation; symbols (£ €), emoji and typographic punctuation do not. Node only: the function is
// sliced out of offscreen.js (the file registers chrome listeners at load, so it is not required whole).
// Run: node tests/offscreen-language.test.js
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'offscreen.js'), 'utf8');
const start = src.indexOf('const NON_ASCII_LETTER');
const end = src.indexOf('}', src.indexOf('function looksNonEnglish')) + 1;
const looksNonEnglish = new Function(`${src.slice(start, end)}; return looksNonEnglish;`)();
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

const english = ['Get 50 free spins when you deposit £/€10', 'Spin now 🎰🔥 big wins', '“Smart quotes” — dashes… and ™ ® ©', 'Price: ¥500 · 20°C', 'plain ascii text'];
const foreign = ['Nhận thưởng miễn phí', 'Nhận thưởng', '日本語のテキスト', 'Привет мир', 'café crème'];
chk('English text with currency symbols, emoji and punctuation is NOT sent to translation', english.every((t) => !looksNonEnglish(t)), english.filter(looksNonEnglish).join(' | '));
chk('Vietnamese (NFC and NFD), Japanese, Russian, French letters ARE sent to translation', foreign.every(looksNonEnglish), foreign.filter((t) => !looksNonEnglish(t)).join(' | '));
console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
