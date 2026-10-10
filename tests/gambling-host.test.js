// Node-only unit test for extension/gambling-host.js (P150, redirect-hijack hostname matcher).
// Precision/recall on real host lists: training/hijack_eval/evaluate.js. Run: node tests/gambling-host.test.js
const path = require('path');
const { looksLikeGamblingUrl: m, gamblingHostEvidence: ev, splitHost } = require(path.join(__dirname, '..', 'extension', 'gambling-host.js'));
let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x !== undefined ? '  ' + x : ''}`); };
const all = (urls, want) => urls.filter((u) => m(u) !== want);

const gambling = [
  'https://www.doubledowncasino.com/', 'https://www.666casino.com/', 'https://1xbet.com/', 'https://bet365.com/',
  'https://sportsbet.io/', 'https://22bett22.com/', 'https://www.b-bets.com/', 'https://casino.chanz.com/',
  'https://www.pokerstars.com/', 'https://www.slotomania.com/', 'https://lottomatica.it/', 'https://fon.bet/',
  'https://nohu90.com/', 'https://taixiu.club/',
  // weak shape on an uncommon TLD (rotating Asian hijack domains)
  'https://bom88.fashion/', 'https://bom88.trading/', 'https://rikvip.forex/', 'https://win79.haus/', 'https://u8882.ink/',
  // known list (no keyword)
  'https://www.pinnacle.com/', 'https://fanduel.com/', 'https://go88d.me/', 'https://hitclub.maison/'
];
chk('G1 gambling hosts match (keyword, bet token, TLD, weak+uncommon TLD, known list)', all(gambling, true).length === 0, all(gambling, true).join(' '));

const notGambling = [
  // P150: the old regex read PATHS and matched ordinary words/versions
  'https://en.wikipedia.org/wiki/Poker', 'https://en.wikipedia.org/wiki/Tibet', 'https://www.apple.com/iphone15',
  'https://www.microsoft.com/windows11', 'https://calendly.com/booking/slots', 'https://www.who.int/covid19',
  'https://www.alphabet.com/', 'https://www.sherbet.com/', 'https://www.darwin.gov.au/', 'https://www.cloud9.gg/',
  'https://www.office365.com/', 'https://www.news24.com/', 'https://www.betterhelp.com/', 'https://www.bethesda.net/',
  // anti-gambling sites say "gambl" in the hostname
  'https://www.gambleaware.org/', 'https://responsiblegambling.org/', 'https://www.gamcare.org.uk/',
  // weak shape on a common TLD is not enough
  'https://www.samsclub.com/', 'https://www.1688.com/', 'https://www.99acres.com/', 'https://www.cygwin.com/',
  // keyword exceptions seen in the top 100k
  'https://chatroulette.com/', 'https://httpbingo.org/', 'https://pokerogue.net/', 'https://www.timeslot.com/',
  'https://betanews.com/', 'https://betakit.com/', 'https://www.betseyjohnson.com/', 'https://sloth.example.com/',
  // not http(s) / unparsable
  'chrome://extensions/', 'about:blank', 'not a url'
];
chk('N1 ordinary hosts, paths, anti-gambling sites, exceptions: no match', all(notGambling, false).length === 0, all(notGambling, false).join(' '));

chk('S1 path is ignored (casino in the path of an ordinary host)', !m('https://news.example.com/casino-industry-report'));
chk('S2 hostname tokenization: go88d -> go, 88, d; doubledowncasino keyword inside a label',
  ev('go88d.xyz').reasons.includes('weak:lucky-digits') && ev('doubledowncasino.com').reasons.includes('keyword:casino'));
chk('S3 two-label public suffix: betway.co.za registrable label is betway', splitHost('www.betway.co.za').registrable === 'betway');
chk('S4 weak shape needs an uncommon TLD: bom88.com no, bom88.fashion yes', !m('https://bom88.com/') && m('https://bom88.fashion/'));
chk('S5 subdomain keyword counts (casino.chanz.com), www stripped', m('https://casino.chanz.com/') && splitHost('www2.example.com').host === 'example.com');

console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
