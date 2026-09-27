// Interactive terminal labeler for training/data/collected_raw.jsonl. Flattens page captures into
// candidate segment strings (deduped by text), shows each with its URL/title, and appends your
// label to training/data/contributed.jsonl (schema: docs/classifier_training_pipeline.txt section 2).
// Label by the rules in docs/label_policy.txt (the prompt below shows names only). Already-labeled
// text is skipped, so sessions resume.
// page.adSignals[].sequence candidates are DELIBERATELY EXCLUDED (P122): that text is pattern-
// matched by extractAdSignals() and never reaches the NLI text classifier in production — training
// the classifier on it teaches it inputs it will never actually see. Some of it (bare image alt
// text like "Tài Xỉu") is also short enough that MIN_SEGMENT_WORDS would have dropped it from
// extractSegments() too. See docs/improvements.txt.
// Only candidates present in training/data/translated.jsonl (`npm run translate`) are shown: the
// classifier is English-only (translate-then-classify), so the stored `text` must be the English
// translation, matching production; the original is shown alongside to judge translation quality.
// Manual path only — an LLM-assisted path (training/label.py) is planned, not built.
// Usage: node label_cli.js  (or `npm run label` from training/collector/)
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const DATA_DIR = path.join(__dirname, 'data');
const RAW_PATH = path.join(DATA_DIR, 'collected_raw.jsonl');
const TRANSLATED_PATH = path.join(DATA_DIR, 'translated.jsonl');
const OUT_PATH = path.join(DATA_DIR, 'contributed.jsonl');
const WRAP_WIDTH = 78;

// Matches the 3 v1 "must" label strings in docs/new_feature_plan.txt.
const PRIMARY_LABELS = {
  1: 'social_casino',
  2: 'gambling_operator',
  3: 'non_gambling'
};
// The 2 v1 "optional" classes — recorded as sub_tags metadata alongside a
// primary label, not as alternatives to one (see the plan's Taxonomy
// section for why).
const SUB_TAGS = {
  g: 'gambling_news',
  a: 'anti_gambling'
};

function readJsonlLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function loadAlreadyLabeledTexts() {
  const seen = new Set();
  for (const name of ['contributed.jsonl', 'seed.jsonl']) {
    for (const row of readJsonlLines(path.join(DATA_DIR, name))) {
      if (row && typeof row.text === 'string') seen.add(row.text);
    }
  }
  return seen;
}

function loadTranslations() {
  const map = new Map();
  for (const row of readJsonlLines(TRANSLATED_PATH)) {
    if (row && typeof row.originalText === 'string') map.set(row.originalText, row);
  }
  return map;
}

// Flattens every page capture's segments into one candidate list, deduped by exact text — the same
// segment often appears verbatim across multiple page loads of the same site. adSignals are not
// included (see the file header comment, P122).
function collectCandidates(translations) {
  const pages = readJsonlLines(RAW_PATH);
  const candidates = [];
  const seenText = new Set();
  for (const page of pages) {
    const ctx = { url: page.url, title: page.title };
    for (const text of page.segments || []) {
      if (!text || seenText.has(text)) continue;
      seenText.add(text);
      candidates.push({ text, translation: translations.get(text), ...ctx });
    }
  }
  return candidates;
}

function appendJsonlLine(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, 'utf8');
}

function wrapText(text, width) {
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    if (`${line} ${word}`.trim().length > width) {
      lines.push(line.trim());
      line = word;
    } else {
      line = `${line} ${word}`;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

function prompt(rl, question) {
  return new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));
}

async function main() {
  if (!fs.existsSync(RAW_PATH)) {
    console.log(`[label] ${RAW_PATH} not found — run the collector first (see training/collector/).`);
    return;
  }

  const translations = loadTranslations();
  const already = loadAlreadyLabeledTexts();
  const all = collectCandidates(translations);
  const untranslated = all.filter((c) => !c.translation);
  const translatable = all.filter((c) => c.translation);
  // Dedup against contributed.jsonl/seed.jsonl by the TRANSLATED text —
  // that's what actually ends up in the `text` field there, not the
  // original-language capture.
  const remaining = translatable.filter((c) => !already.has(c.translation.translatedText));

  console.log(
    `[label] ${all.length} unique candidate(s) total — ${untranslated.length} not yet translated, ` +
      `${translatable.length} translatable (${translatable.length - remaining.length} already labeled, ` +
      `${remaining.length} remaining).`
  );
  if (untranslated.length > 0) {
    console.log(`[label] run "npm run translate" (from training/collector/) to unlock the untranslated ones.`);
  }
  if (remaining.length === 0) {
    console.log('[label] nothing left to label right now.');
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let labeled = 0;
  let skipped = 0;

  for (let i = 0; i < remaining.length; i++) {
    const c = remaining[i];
    const { translatedText, lang } = c.translation;
    const isTranslated = translatedText !== c.text;

    console.log(`\n${'='.repeat(WRAP_WIDTH)}`);
    console.log(`[${i + 1}/${remaining.length}]`);
    console.log(`source: ${c.url}${c.title ? ` — "${c.title}"` : ''}`);
    console.log('-'.repeat(WRAP_WIDTH));
    if (isTranslated) {
      console.log(`[original, ${lang}]`);
      wrapText(c.text, WRAP_WIDTH).forEach((line) => console.log(line));
      console.log(`\n[translated to English — this is what gets stored/trained on]`);
      wrapText(translatedText, WRAP_WIDTH).forEach((line) => console.log(line));
    } else {
      wrapText(translatedText, WRAP_WIDTH).forEach((line) => console.log(line));
    }
    console.log('-'.repeat(WRAP_WIDTH));

    const answer = await prompt(
      rl,
      '[1] social_casino  [2] gambling_operator  [3] non_gambling  [s] skip  [q] quit\n> '
    );

    if (answer === 'q') break;
    const label = PRIMARY_LABELS[answer];
    if (!label) {
      if (answer !== 's' && answer !== '') console.log('(not recognized — treated as skip)');
      skipped++;
      continue;
    }

    const subAnswer = await prompt(rl, 'sub_tag? [enter] none  [g] gambling_news  [a] anti_gambling\n> ');
    const subTags = SUB_TAGS[subAnswer] ? [SUB_TAGS[subAnswer]] : [];

    appendJsonlLine(OUT_PATH, {
      text: translatedText,
      label,
      sub_tags: subTags,
      lang: 'en',
      source: 'user_capture',
      labeled_by: 'human',
      reviewed: true,
      date_added: new Date().toISOString().slice(0, 10),
      notes: `from ${c.url}${isTranslated ? `; translated from ${lang}` : ''}`
    });
    labeled++;
  }

  rl.close();
  console.log(`\n[label] session done: ${labeled} labeled, ${skipped} skipped.`);
  console.log(`[label] output: ${OUT_PATH}`);
}

main().catch((err) => {
  console.error('[label] fatal error:', err);
  process.exit(1);
});
