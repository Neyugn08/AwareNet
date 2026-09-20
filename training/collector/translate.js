// Translates unique segment/ad-signal text from collected_raw.jsonl to English with Chrome's
// on-device Translator/LanguageDetector (the API the extension itself uses) into
// training/data/translated.jsonl — a SEPARATE file: the original-language data is never modified
// (Vietnamese gambling data is rare; keep both).
// Runs HEADED: Translator.availability() hung in headless during development. Reuses
// interactive.js's persistent profile (its translation model may already be downloaded).
// Resumable: only text not yet in translated.jsonl is processed; failures/timeouts are left
// unwritten so they are retried on the next run.
// Usage: npm run translate (from training/collector/)
'use strict';

const path = require('path');
const { chromium } = require('playwright');
const { RAW_OUTPUT_PATH, TRANSLATED_OUTPUT_PATH, appendJsonlLine, readJsonlLines } = require('./extract');

const USER_DATA_DIR = path.join(__dirname, '.chrome-profile');
// Per-item timeout. Deliberately generous — on-device translation can be
// slow, especially before any model is cached. Placeholder, unvalidated.
const TRANSLATE_TIMEOUT_MS = 45000;

function collectUniqueTexts() {
  const pages = readJsonlLines(RAW_OUTPUT_PATH);
  const items = [];
  const seen = new Set();
  for (const page of pages) {
    const ctx = { url: page.url, title: page.title };
    for (const text of page.segments || []) {
      if (!text || seen.has(text)) continue;
      seen.add(text);
      items.push({ text, ...ctx });
    }
    for (const signal of page.adSignals || []) {
      const text = signal && signal.sequence;
      if (!text || seen.has(text)) continue;
      seen.add(text);
      items.push({ text, ...ctx });
    }
  }
  return items;
}

function alreadyTranslatedTexts() {
  const seen = new Set();
  for (const row of readJsonlLines(TRANSLATED_OUTPUT_PATH)) {
    if (row && typeof row.originalText === 'string') seen.add(row.originalText);
  }
  return seen;
}

// Runs inside the page. Detects language, translates to English if needed.
// Resolves with { error } set (never throws) on any in-page failure, so a
// single bad segment can't kill the whole batch — the caller decides
// whether to write or skip-and-retry based on that.
function translateInPage(inputText) {
  return (async () => {
    const result = { originalText: inputText, translatedText: inputText, lang: 'unknown', translated: false };
    try {
      if (typeof self.LanguageDetector === 'undefined' || typeof self.Translator === 'undefined') {
        result.error = 'Translator/LanguageDetector API not available in this browser';
        return result;
      }
      const detector = await self.LanguageDetector.create();
      const detections = await detector.detect(inputText);
      const top = detections && detections[0];
      result.lang = (top && top.detectedLanguage) || 'unknown';
      if (result.lang === 'en' || result.lang === 'unknown') return result;
      const translator = await self.Translator.create({ sourceLanguage: result.lang, targetLanguage: 'en' });
      result.translatedText = await translator.translate(inputText);
      result.translated = true;
      return result;
    } catch (err) {
      result.error = String(err);
      return result;
    }
  })();
}

async function main() {
  const items = collectUniqueTexts();
  if (items.length === 0) {
    console.log(`[translate] no captures in ${RAW_OUTPUT_PATH} yet — run the collector first.`);
    return;
  }
  const already = alreadyTranslatedTexts();
  const remaining = items.filter((item) => !already.has(item.text));

  console.log(
    `[translate] ${items.length} unique text(s), ${items.length - remaining.length} already translated, ` +
      `${remaining.length} remaining.`
  );
  if (remaining.length === 0) {
    console.log('[translate] nothing to do.');
    return;
  }

  const context = await chromium.launchPersistentContext(USER_DATA_DIR, { headless: false });
  const page = context.pages()[0] || (await context.newPage());
  await page.goto('about:blank');

  const apiCheck = await page.evaluate(
    () => typeof self.Translator !== 'undefined' && typeof self.LanguageDetector !== 'undefined'
  );
  if (!apiCheck) {
    console.error(
      '[translate] self.Translator/self.LanguageDetector are not available in this browser — ' +
        'nothing can be translated. Confirm the same Chrome build the extension itself runs in ' +
        'supports the on-device Translator API.'
    );
    await context.close();
    process.exitCode = 1;
    return;
  }

  let translated = 0;
  let unchanged = 0;
  let failed = 0;

  for (let i = 0; i < remaining.length; i++) {
    const item = remaining[i];
    let result;
    try {
      // page.evaluate() has no built-in timeout of its own — without this
      // race, a genuinely stuck model download (or any other in-page hang)
      // would block the whole batch forever on one item.
      result = await Promise.race([
        page.evaluate(translateInPage, item.text),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), TRANSLATE_TIMEOUT_MS))
      ]);
    } catch (err) {
      failed++;
      console.warn(
        `[translate] [${i + 1}/${remaining.length}] page.evaluate failed (${err.message}) — ` +
          'will retry next run.'
      );
      continue;
    }

    if (result.error) {
      failed++;
      console.warn(
        `[translate] [${i + 1}/${remaining.length}] failed (${result.error}) — will retry next run: ` +
          `"${item.text.slice(0, 60)}"`
      );
      continue;
    }

    appendJsonlLine(TRANSLATED_OUTPUT_PATH, {
      originalText: result.originalText,
      translatedText: result.translatedText,
      lang: result.lang,
      url: item.url,
      title: item.title
    });

    if (result.translated) {
      translated++;
      console.log(`[translate] [${i + 1}/${remaining.length}] ${result.lang}→en`);
    } else {
      unchanged++;
      console.log(`[translate] [${i + 1}/${remaining.length}] already English/undetected — kept as-is.`);
    }
  }

  await context.close();
  console.log(`[translate] done: ${translated} translated, ${unchanged} already English, ${failed} failed (will retry next run).`);
  console.log(`[translate] output: ${TRANSLATED_OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('[translate] fatal error:', err);
  process.exit(1);
});
