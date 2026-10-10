// P150 evaluation: the OLD redirect regex (hostname + path) vs the NEW hostname matcher
// (extension/gambling-host.js), with and without its known-domain list. Prints recall on gambling
// hosts, false positives on hand-picked negatives, and precision on Tranco top-10k matches.
// Run: node training/hijack_eval/evaluate.js [path/to/tranco-top-1m.csv]
// The Tranco list is not committed (https://tranco-list.eu/top-1m.csv.zip); without it the
// top-10k section is skipped. See README.md.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const gh = require(path.join(ROOT, 'extension', 'gambling-host.js'));

// The pre-P150 background.js rule, verbatim.
const OLD_BRAND = /\b[a-z]{2,10}(vip|win|bet|8{1,2}|9{1,2}|\d{2,3})\b/i;
const OLD_KEYWORD =
  /\b(bet|betting|casino|slots?|jackpot|wager|free spins?|deposit bonus|poker|roulette|blackjack|sportsbook|no deposit|gambling|gamble)\b/i;
function oldMatch(urlString) {
  try {
    const u = new URL(urlString);
    const hay = `${u.hostname}${u.pathname}`;
    return OLD_BRAND.test(hay) || OLD_KEYWORD.test(hay);
  } catch {
    return false;
  }
}
function newMatch(urlString) {
  return gh.looksLikeGamblingUrl(urlString);
}
function newRulesOnly(urlString) {
  // The same decision with the known-domain list emptied: what the rules alone generalize to.
  const saved = [...gh.KNOWN_GAMBLING_DOMAINS];
  gh.KNOWN_GAMBLING_DOMAINS.clear();
  try {
    return gh.looksLikeGamblingUrl(urlString);
  } finally {
    saved.forEach((d) => gh.KNOWN_GAMBLING_DOMAINS.add(d));
  }
}
const MATCHERS = [['old regex', oldMatch], ['new, rules only', newRulesOnly], ['new (rules + known list)', newMatch]];

const URL_RE = /https?:\/\/[^\s,;)\]"']+/;
function firstUrlHosts(label) {
  const hosts = new Set();
  for (const f of fs.readdirSync(path.join(ROOT, 'training', 'data'))) {
    if (!f.endsWith('.jsonl') || f.includes('.bak')) continue;
    for (const line of fs.readFileSync(path.join(ROOT, 'training', 'data', f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.label !== label) continue;
      const m = URL_RE.exec(row.notes || '');
      if (m) { try { hosts.add(new URL(m[0]).hostname); } catch {} }
    }
  }
  return [...hosts].sort();
}
function listFile(file) {
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');

function recall(title, urls) {
  console.log(`\n${title} (${urls.length})`);
  for (const [name, fn] of MATCHERS) {
    const missed = urls.filter((u) => !fn(u));
    console.log(`  ${name.padEnd(26)} ${String(urls.length - missed.length).padStart(4)}/${urls.length}  recall ${pct(urls.length - missed.length, urls.length)}`);
    if (process.env.VERBOSE && missed.length) console.log(`      missed: ${missed.map((u) => new URL(u).hostname).join(' ')}`);
  }
}

const operators = firstUrlHosts('gambling_operator').map((h) => `https://${h}/`);
const top100 = listFile(path.join(ROOT, 'training', 'urls_operators_top100.txt'));
const social = firstUrlHosts('social_casino').map((h) => `https://${h}/`);
console.log('P150 redirect-blocking matcher evaluation');
console.log('NOTE: the known list is BUILT from the two operator sets below, so "rules + known list" is');
console.log('100% there by construction; "rules only" is the number that generalizes to new domains.');
recall('Operator hosts in training/data (first URL of each gambling_operator row)', operators);
recall('training/urls_operators_top100.txt', top100);
recall('Social-casino hosts in training/data (not in the known list)', social);

const negatives = listFile(path.join(__dirname, 'negatives.txt'));
console.log(`\nHand-picked NOT-gambling URLs, negatives.txt (${negatives.length}) — false positives:`);
for (const [name, fn] of MATCHERS) {
  const fp = negatives.filter((u) => fn(u));
  console.log(`  ${name.padEnd(26)} ${String(fp.length).padStart(4)}/${negatives.length}${fp.length ? '  ' + fp.map((u) => u.replace(/^https?:\/\/(www\.)?/, '')).join(' ') : ''}`);
}

const tranco = process.argv[2];
if (!tranco || !fs.existsSync(tranco)) {
  console.log('\n(Tranco list not given: top-10k section skipped.)');
} else {
  const labels = new Map(listFile(path.join(__dirname, 'tranco_top10k_labels.tsv')).map((l) => l.split('\t')));
  const top10k = fs.readFileSync(tranco, 'utf8').split('\n').slice(0, 10000).map((l) => l.trim().split(',')[1]).filter(Boolean);
  const gamblingInTop = [...labels].filter(([, l]) => l === 'gambling').length;
  console.log(`\nTranco top 10k: every host matched by either matcher is hand-labelled (tranco_top10k_labels.tsv);`);
  console.log(`${gamblingInTop} gambling hosts found by either (recall below is relative to that union):`);
  for (const [name, fn] of MATCHERS) {
    const c = { gambling: 0, not: 0, unsure: 0, unlabelled: 0 };
    for (const h of top10k) if (fn(`https://${h}/`)) c[labels.get(h) || 'unlabelled']++;
    const decided = c.gambling + c.not;
    console.log(`  ${name.padEnd(26)} matches ${String(c.gambling + c.not + c.unsure + c.unlabelled).padStart(4)}: gambling ${c.gambling}, NOT ${c.not}, unsure ${c.unsure}` +
      `${c.unlabelled ? `, UNLABELLED ${c.unlabelled}` : ''}  precision ${pct(c.gambling, decided)}  recall ${pct(c.gambling, gamblingInTop)}`);
  }
}
