// Translates unique segment/ad-signal text from collected_raw.jsonl to English with Chrome's
// on-device Translator into training/data/translated.jsonl — a SEPARATE file: the original-language
// data is never modified (Vietnamese gambling data is rare; keep both).
//
// The source language is detected LOCALLY (detectSourceLanguage: Vietnamese-letter and script rules,
// then `tinyld`), not by Chrome's LanguageDetector: Playwright's Chromium reports it 'unavailable'
// (it ships the Translator models but not the detection one). Text with no non-ASCII LETTER (plain
// English, or English with currency/emoji symbols) is kept as-is, like production (offscreen.js
// skips ASCII), so the browser only runs for the rest.
//
// Runs HEADED: Translator.availability() hung in headless during development. Uses the SAME
// persistent profile as interactive.js (USER_DATA_DIR in extract.js), so a downloaded translation
// model is reused. Do not run it while interactive.js has that profile open.
// Resumable: only text not yet in translated.jsonl is processed; failures/timeouts are left
// unwritten so they are retried on the next run.
// Usage: npm run translate (from training/collector/)
//        node translate.js --plan              classify only: no browser, no writes
//        node translate.js --channel=chrome    use an installed Google Chrome instead of Playwright's Chromium
//        node translate.js --headless          no window (tests / CI; availability() may hang in the default headless shell)
'use strict';

const { chromium } = require('playwright');
const { detect } = require('tinyld');
const {
  RAW_OUTPUT_PATH,
  TRANSLATED_OUTPUT_PATH,
  USER_DATA_DIR,
  appendJsonlLine,
  readJsonlLines,
  migrateProfileIfNeeded
} = require('./extract');

// Per-item timeout. Deliberately generous — on-device translation can be
// slow, especially before any model is cached. Placeholder, unvalidated.
const TRANSLATE_TIMEOUT_MS = 45000;
// Preparing a language's model can include a download of tens of MB, so it gets far longer...
const MODEL_READY_TIMEOUT_MS = 10 * 60 * 1000;
// ...but a download that has shown NO progress for this long is not going to start (see main()).
const MODEL_STALL_MS = Number(process.env.RISK_EXT_STALL_MS) || 2 * 60 * 1000; // env: tests only
// Stop the run after this many failures in a row (a stuck API would otherwise burn
// TRANSLATE_TIMEOUT_MS on every remaining text).
const MAX_CONSECUTIVE_FAILURES = 5;

// Translator is a [SecureContext] API: on about:blank (NOT a secure context) it does not exist at
// all. This origin is served offline by a route, so no network is needed.
const SECURE_ORIGIN = 'https://translate-collector.test/';

// ---------- language detection (local; unit-tested in tests/collector.test.js) ----------

// Same set offscreen.js strips before its non-ASCII test: typographic punctuation says nothing
// about language.
const NON_LANGUAGE_PUNCTUATION = /[‘’“”–—…™®© •·]/g;
// Letters only Vietnamese uses (tone-stacked vowels, đ, ơ, ư, ă): a very reliable signal. The
// accents shared with Latin languages (à á í ã ...) are deliberately NOT here.
const VIETNAMESE_LETTERS = /[ạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹđĐơƠưƯăĂ]/;
// Vietnamese phrases that carry only shared accents ("SÒNG BÀI ...").
const VIETNAMESE_PHRASES = /s[òo]ng b[àa]i/i;
const CYRILLIC_LANGUAGES = ['ru', 'uk', 'bg', 'sr', 'mk', 'be'];

// An ad-signal "sequence" is markup (`<img> alt="..." title="..." src="..."`), whose URLs and
// base64 pollute detection and translation. Only its alt/title text is language.
function textForDetection(text) {
  if (!/^<\w+>/.test(text)) return text;
  const alt = (text.match(/\balt="([^"]*)"/) || [])[1] || '';
  const title = (text.match(/\btitle="([^"]*)"/) || [])[1] || '';
  return `${alt} ${title}`.trim();
}

// True when there is a non-ASCII LETTER (production: any non-ASCII character). Currency symbols,
// emoji and stars in English copy ("Bonus Upto ₹25,000 ⭐") are not language.
function needsTranslation(text) {
  const letters = textForDetection(text).replace(NON_LANGUAGE_PUNCTUATION, '').replace(/[^\p{L}]/gu, '');
  return /[^\x00-\x7F]/.test(letters);
}

// Returns a BCP-47 code, or 'und'. Order: Vietnamese-specific letters -> Sinhala -> Cyrillic (a
// Cyrillic text with Latin brand names must not be judged on the Latin part) -> tinyld.
function detectSourceLanguage(text) {
  const t = textForDetection(text).normalize('NFC'); // Vietnamese exists composed and decomposed
  if (VIETNAMESE_LETTERS.test(t) || VIETNAMESE_PHRASES.test(t)) return 'vi';
  if (/\p{Script=Sinhala}/u.test(t)) return 'si';
  const letters = t.replace(/[^\p{L}]/gu, '');
  const cyrillic = (t.match(/\p{Script=Cyrillic}+/gu) || []).join(' ');
  if (cyrillic && cyrillic.replace(/\s/g, '').length / Math.max(letters.length, 1) >= 0.3) {
    const guess = detect(cyrillic);
    return CYRILLIC_LANGUAGES.includes(guess) ? guess : 'ru';
  }
  return detect(t) || 'und';
}

// ---------- browser side ----------

async function openSecurePage(context) {
  await context.route(`${SECURE_ORIGIN}**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>translate-collector</title>' })
  );
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(SECURE_ORIGIN);
  return page;
}

// Translator.create() only downloads a model under transient user activation. Playwright's
// page.evaluate() runs with a user gesture (navigator.userActivation.isActive is true inside it;
// tests/collector.test.js pins this), so no extra CDP plumbing is needed.

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// Runs inside the page: make the <lang> -> en translator ready (downloading its model if needed;
// progress goes to the console, which main() forwards) and cache it. Never throws.
function prepareTranslatorInPage(lang) {
  return (async () => {
    try {
      if (typeof self.Translator === 'undefined') {
        return { state: 'error', error: self.isSecureContext ? 'Translator API not available in this browser' : 'page is not a secure context (the Translator API is hidden there)' };
      }
      const cache = (self.__collector = self.__collector || { translators: {} });
      if (cache.translators[lang]) return { state: 'ready' };
      const availability = await self.Translator.availability({ sourceLanguage: lang, targetLanguage: 'en' });
      console.log(`[translate-page] ${lang}->en availability: ${availability}`);
      if (availability === 'unavailable') return { state: 'unavailable' };
      let lastPct = -1;
      cache.translators[lang] = await self.Translator.create({
        sourceLanguage: lang,
        targetLanguage: 'en',
        monitor(m) {
          m.addEventListener('downloadprogress', (e) => {
            const pct = Math.floor(e.loaded * 100);
            if (pct >= lastPct + 5) {
              lastPct = pct;
              console.log(`[translate-page] downloading ${lang}->en model: ${pct}%`);
            }
          });
        }
      });
      return { state: 'ready', wasDownloaded: availability !== 'available' };
    } catch (err) {
      return { state: 'error', error: String(err) };
    }
  })();
}

// Runs inside the page: translate with the cached translator. Resolves with { error } on any
// in-page failure (never throws), so one bad segment cannot kill the batch.
function translateInPage(arg) {
  return (async () => {
    try {
      const cache = self.__collector;
      const translator = cache && cache.translators[arg.lang];
      if (!translator) return { error: `no translator prepared for ${arg.lang}` };
      return { translatedText: await translator.translate(arg.text) };
    } catch (err) {
      return { error: String(err) };
    }
  })();
}

// ---------- data ----------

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

const writeRow = (item, translatedText, lang) =>
  appendJsonlLine(TRANSLATED_OUTPUT_PATH, { originalText: item.text, translatedText, lang, url: item.url, title: item.title });

// Splits the remaining items into "keep as-is" (no non-ASCII letter, or detected English/unknown)
// and "translate" (grouped by detected language). No browser, no writes.
function planItems(remaining) {
  const keep = [];
  const byLang = new Map();
  for (const item of remaining) {
    if (!needsTranslation(item.text)) {
      keep.push({ item, lang: 'en' });
      continue;
    }
    const lang = detectSourceLanguage(item.text);
    if (lang === 'en' || lang === 'und') {
      keep.push({ item, lang: lang === 'en' ? 'en' : 'unknown' });
      continue;
    }
    if (!byLang.has(lang)) byLang.set(lang, []);
    byLang.get(lang).push(item);
  }
  return { keep, byLang };
}

async function main() {
  const planOnly = process.argv.includes('--plan');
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

  const { keep, byLang } = planItems(remaining);
  const langs = [...byLang.entries()].sort((a, b) => b[1].length - a[1].length);
  console.log(
    `[translate] plan: ${keep.length} kept as-is (no non-ASCII letters, or detected English/unknown), ` +
      `${remaining.length - keep.length} to translate: ${langs.map(([l, list]) => `${l}:${list.length}`).join(' ')}`
  );
  if (planOnly) {
    console.log('[translate] --plan: nothing written, no browser started.');
    return;
  }

  // Text that needs no translation is final; write it now (also survives a later browser failure).
  for (const { item, lang } of keep) writeRow(item, item.text, lang);
  if (langs.length === 0) {
    console.log(`[translate] done: ${keep.length} kept as-is, nothing to translate.`);
    console.log(`[translate] output: ${TRANSLATED_OUTPUT_PATH}`);
    return;
  }

  migrateProfileIfNeeded();
  const channelArg = process.argv.find((a) => a.startsWith('--channel='));
  const context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    headless: process.argv.includes('--headless'),
    ...(channelArg ? { channel: channelArg.slice('--channel='.length) } : {})
  });
  const page = await openSecurePage(context);
  let lastPageActivityAt = Date.now();
  page.on('console', (msg) => {
    if (!msg.text().startsWith('[translate-page]')) return;
    lastPageActivityAt = Date.now();
    console.log(msg.text());
  });
  // Resolves with the page's answer, or rejects when the page shows no sign of life for
  // MODEL_STALL_MS (a download that never starts would otherwise look like "still working").
  const prepareTranslator = (lang) => {
    lastPageActivityAt = Date.now();
    let watchdog;
    const stalled = new Promise((_, reject) => {
      watchdog = setInterval(() => {
        if (Date.now() - lastPageActivityAt > MODEL_STALL_MS) reject(new Error('STALL'));
      }, 5000);
    });
    return withTimeout(Promise.race([page.evaluate(prepareTranslatorInPage, lang), stalled]), MODEL_READY_TIMEOUT_MS, 'model preparation timed out').finally(() =>
      clearInterval(watchdog)
    );
  };

  let translated = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const skipped = []; // { lang, count, why }
  let stopReason = null; // 'stall' | 'failures'

  for (const [lang, list] of langs) {
    if (stopReason) break;
    // Model readiness (a download can take minutes) is separate from the per-item timeout.
    console.log(`[translate] ${lang}->en: preparing translator for ${list.length} text(s)…`);
    let prep;
    try {
      prep = await prepareTranslator(lang);
    } catch (err) {
      if (err.message === 'STALL') {
        console.error(
          `[translate] ${lang}->en: no model download progress for ${MODEL_STALL_MS / 1000}s. Chrome's on-device translation models are ` +
            "downloaded by the browser itself, and Playwright's bundled Chromium may be unable to do that (it is not Chrome; " +
            'the same happened in a headless test here). Try a real Chrome: `npx playwright install chrome` (needs sudo on Linux), ' +
            'then `node translate.js --channel=chrome`. Nothing was lost: kept-as-is rows are already written; re-run to continue.'
        );
        skipped.push({ lang, count: list.length, why: 'model download never started' });
        stopReason = 'stall';
        process.exitCode = 1;
        break;
      }
      prep = { state: 'error', error: err.message };
    }
    if (prep.state === 'unavailable') {
      skipped.push({ lang, count: list.length, why: 'Chrome has no translator for this language' });
      console.log(`[translate] ${lang}->en: unavailable in this browser — skipping ${list.length} text(s)`);
      continue;
    }
    if (prep.state === 'error') {
      skipped.push({ lang, count: list.length, why: prep.error });
      console.warn(`[translate] ${lang}->en: could not prepare (${prep.error}) — skipping ${list.length} text(s), will retry next run`);
      if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) stopReason = 'failures';
      continue;
    }
    consecutiveFailures = 0;

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      let result;
      try {
        // page.evaluate() has no built-in timeout of its own — without this race, a stuck translation
        // would block the whole batch forever on one item.
        result = await withTimeout(
          page.evaluate(translateInPage, { lang, text: textForDetection(item.text) }),
          TRANSLATE_TIMEOUT_MS,
          'timed out'
        );
      } catch (err) {
        result = { error: err.message };
      }
      if (result.error) {
        failed++;
        console.warn(`[translate] ${lang}->en [${i + 1}/${list.length}] failed (${result.error}) — will retry next run: "${item.text.slice(0, 50)}"`);
        if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          stopReason = 'failures';
          break;
        }
        continue;
      }
      consecutiveFailures = 0;
      writeRow(item, result.translatedText, lang);
      translated++;
      if ((i + 1) % 25 === 0 || i + 1 === list.length) console.log(`[translate] ${lang}->en: ${i + 1}/${list.length}`);
    }
  }

  if (stopReason === 'failures') {
    console.error(
      `[translate] stopped: ${MAX_CONSECUTIVE_FAILURES} failures in a row (see above). Fix the cause, then re-run — ` +
        'already-translated text is skipped.'
    );
    process.exitCode = 1;
  }
  await context.close();
  console.log(`[translate] done: ${translated} translated, ${keep.length} kept as-is, ${failed} failed (retry next run).`);
  if (skipped.length > 0) {
    console.log('[translate] NOT translated (not written; they stay "remaining"):');
    skipped.forEach((s) => console.log(`   ${s.lang}: ${s.count} text(s) — ${s.why}`));
  }
  console.log(`[translate] output: ${TRANSLATED_OUTPUT_PATH}`);
}

module.exports = {
  openSecurePage,
  translateInPage,
  prepareTranslatorInPage,
  needsTranslation,
  detectSourceLanguage,
  textForDetection,
  planItems,
  SECURE_ORIGIN,
  MAX_CONSECUTIVE_FAILURES
};

// Guarded so the helpers can be required (tested) without launching a browser.
if (require.main === module) {
  main().catch((err) => {
    console.error('[translate] fatal error:', err);
    process.exit(1);
  });
}
