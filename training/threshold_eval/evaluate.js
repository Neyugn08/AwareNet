// Threshold check for the text classifier: scores labeled rows with the production int8 model and
// judges them with the production decision code, then sweeps FLAG_THRESHOLD /
// HIGH_CONFIDENCE_THRESHOLD / NEUTRAL_MARGIN. See README.md in this folder.
// Zero drift by construction:
//   - model: extension/libs/transformers.web.min.js + ort-wasm in headless Chromium, the same
//     pipeline() call and options as extension/classifier-worker.js, and its call-time
//     CLASSIFY_OPTIONS (read from the worker source, P140), weights by default from the Hub repo the
//     worker's CLASSIFIER_MODEL_ID names (the live model), or a local export with --model-dir;
//   - decisions: the real extension/content.js injected with a stubbed chrome; gamblingReadingOf() /
//     segmentQualifies() / decideTextFlag() are called directly (the P141 combined score included). Its three threshold consts are
//     rewritten to `let` in the injected copy so the sweep can reassign them (bodies untouched);
//   - reshaping: toZeroShotShape() is sliced out of classifier-worker.js and evaluated as-is.
// One mode: exactly what the extension does now. (Until R88 it also compared the winner-only output
// of the P140 bug and a P141 preview; those are production now — see docs/changes.txt R86/R88.)
// Rows are single segments, so this measures SEGMENT qualification, not page decisions.
// Usage: node training/threshold_eval/evaluate.js [--no-val] [--resplit] [--include-synthetic]
//          [--model-dir <export_onnx.py output dir>] [--val-file <jsonl>]
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..', '..');
const { chromium } = require(path.join(REPO, 'training', 'collector', 'node_modules', 'playwright'));
const EXT_DIR = path.join(REPO, 'extension');
const argv = process.argv.slice(2);
const optValue = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};
// The live model: read from classifier-worker.js so this never scores a stale one (R106: it was
// hardcoded to run13's repo after the extension had moved to run17).
function productionModelId() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'classifier-worker.js'), 'utf8');
  const m = src.match(/const CLASSIFIER_MODEL_ID = '([^']+)';/);
  if (!m) throw new Error('classifier-worker.js: CLASSIFIER_MODEL_ID not found — update threshold_eval/evaluate.js');
  return m[1];
}
const HUB_MODEL_ID = productionModelId();
// --model-dir: score a local export_onnx.py output dir instead of the production Hub model.
const MODEL_DIR_ARG = optValue('--model-dir');
const LOCAL_MODEL_DIR = MODEL_DIR_ARG ? path.resolve(MODEL_DIR_ARG) : null;
const MODEL_NAME = LOCAL_MODEL_DIR ? path.basename(LOCAL_MODEL_DIR) : null;
// --val-file: score this jsonl as the val set instead of dump_val.py's run13 split.
const VAL_FILE = optValue('--val-file');
const SEED_PATH = path.join(REPO, 'training', 'data', 'seed.jsonl');
const OUT_DIR = path.join(__dirname, 'out');
const VAL_PATH = path.join(OUT_DIR, 'val.jsonl');

const args = new Set(argv);
// Default: the production model from the Hub (--hub says so explicitly); --model-dir: a local export.
const USE_HUB = !LOCAL_MODEL_DIR;
if (LOCAL_MODEL_DIR && args.has('--hub')) {
  console.error('[threshold-eval] --hub and --model-dir are exclusive');
  process.exit(1);
}
const WITH_VAL = !args.has('--no-val');

const NEUTRAL = 'non_gambling';
const range = (from, to, step) => {
  const out = [];
  for (let v = from; v <= to + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
};
// A 3-way softmax winner can score as low as ~0.34, hence HIGH down to 0.4.
const SWEEP = { flag: range(0.3, 0.7, 0.05), high: range(0.4, 0.95, 0.05), margin: range(0, 0.3, 0.05) };

function readJsonl(p) {
  return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// content.js with its three thresholds made reassignable; fails loudly if the declarations moved.
function patchedContentJs() {
  let src = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
  const current = {};
  for (const [key, name] of [['flag', 'FLAG_THRESHOLD'], ['high', 'HIGH_CONFIDENCE_THRESHOLD'], ['margin', 'NEUTRAL_MARGIN']]) {
    const re = new RegExp(`const ${name} = ([0-9.]+);`);
    const m = src.match(re);
    if (!m) throw new Error(`content.js: could not find "const ${name} = <number>;" — update threshold_eval/evaluate.js`);
    current[key] = Number(m[1]);
    src = src.replace(re, `let ${name} = ${m[1]};`);
  }
  return { src, current };
}

// The worker's call-time options object literal, e.g. "{ top_k: null }" (P140).
function classifyOptionsSource() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'classifier-worker.js'), 'utf8');
  const m = src.match(/const CLASSIFY_OPTIONS = (\{[^}]*\});/);
  if (!m) throw new Error('classifier-worker.js: CLASSIFY_OPTIONS not found — update threshold_eval/evaluate.js');
  return m[1];
}

function toZeroShotShapeSource() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'classifier-worker.js'), 'utf8');
  const start = src.indexOf('function toZeroShotShape(');
  const end = src.indexOf('\n}\n', start);
  if (start === -1 || end === -1) throw new Error('classifier-worker.js: toZeroShotShape() not found');
  return src.slice(start, end + 2);
}

const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.html': 'text/html', '.txt': 'text/plain' };
const HARNESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>threshold-eval</title></head><body>
<script type="module">
import { pipeline, env } from '/ext/libs/transformers.web.min.js';
env.backends.onnx.wasm.wasmPaths = location.origin + '/ext/libs/ort-wasm/';
env.useBrowserCache = false;
window.__load = async (useHub) => {
  if (useHub) { env.allowLocalModels = false; env.allowRemoteModels = true; }
  else { env.allowLocalModels = true; env.allowRemoteModels = false; env.localModelPath = '/models/'; } // relative on purpose: the library skips its local exists-check for http(s) paths, silently dropping the tokenizer
  // Same loading options as classifier-worker.js.
  window.__clf = await pipeline('text-classification', useHub ? '${HUB_MODEL_ID}' : '${MODEL_NAME}', { dtype: 'q8' });
  return true;
};
window.__ready = true;
</script></body></html>`;

function startServer() {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    if (process.env.THRESHOLD_EVAL_DEBUG) console.log('[server]', req.method, url);
    let file = null;
    if (url === '/harness.html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(HARNESS_HTML);
    }
    if (url.startsWith('/ext/')) file = path.join(EXT_DIR, url.slice(5));
    else if (url.startsWith(`/models/${MODEL_NAME}/`)) file = path.join(LOCAL_MODEL_DIR, url.slice(`/models/${MODEL_NAME}/`.length));
    if (!file || !(file.startsWith(REPO) || file.startsWith(LOCAL_MODEL_DIR)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------- metrics (Node side; decisions themselves come from the page) ----------

const isPositive = (label) => label !== NEUTRAL;
function prf(rows, key) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const r of rows) {
    const pred = r[key], pos = isPositive(r.label);
    if (pred && pos) tp++; else if (pred) fp++; else if (pos) fn++; else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { tp, fp, fn, tn, precision, recall, f1 };
}
// 3-label metrics on the top label (argmax) — the primary comparison between models (user priority,
// 2026-09-27): an operator <-> social_casino swap is an error even though the page is still flagged.
const LABELS3 = ['gambling_operator', NEUTRAL, 'social_casino'];
function threeClass(rows) {
  const confusion = Object.fromEntries(LABELS3.map((t) => [t, Object.fromEntries(LABELS3.map((p) => [p, 0]))]));
  for (const r of rows) confusion[r.label][r.full.labels[0]]++;
  const perClass = {};
  for (const l of LABELS3) {
    const tp = confusion[l][l];
    const predicted = LABELS3.reduce((n, t) => n + confusion[t][l], 0);
    const actual = LABELS3.reduce((n, p) => n + confusion[l][p], 0);
    const precision = predicted ? tp / predicted : 0;
    const recall = actual ? tp / actual : 0;
    perClass[l] = { precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0, support: actual };
  }
  // Macro average over labels present in the set (a label with no rows would otherwise count as 0).
  const present = LABELS3.filter((l) => perClass[l].support > 0);
  const macro = (k) => present.reduce((a, l) => a + perClass[l][k], 0) / Math.max(1, present.length);
  const accuracy = rows.filter((r) => r.full.labels[0] === r.label).length / Math.max(1, rows.length);
  return { accuracy, macro: { precision: macro('precision'), recall: macro('recall'), f1: macro('f1') }, perClass, confusion };
}

const fmt = (x) => x.toFixed(3);
const fmtPrf = (m) => `P ${fmt(m.precision)} R ${fmt(m.recall)} F1 ${fmt(m.f1)} (tp ${m.tp} fp ${m.fp} fn ${m.fn} tn ${m.tn})`;
const snippet = (t) => (t.length > 110 ? t.slice(0, 107) + '...' : t).replace(/\s+/g, ' ');

// ---------- main ----------

(async () => {
  const t0 = Date.now();
  if (!USE_HUB && !fs.existsSync(path.join(LOCAL_MODEL_DIR, 'onnx', 'model_quantized.onnx'))) {
    console.error(`[threshold-eval] ${LOCAL_MODEL_DIR}/onnx/model_quantized.onnx missing — run export_onnx.py, or drop --model-dir to score the production model`);
    process.exit(1);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const datasets = [{ name: 'seed', rows: readJsonl(SEED_PATH) }];
  if (WITH_VAL && VAL_FILE) {
    datasets.push({ name: `val (${path.basename(VAL_FILE)})`, rows: readJsonl(VAL_FILE) });
  } else if (WITH_VAL) {
    const splitArgs = ['--resplit', '--include-synthetic'].filter((a) => args.has(a));
    const dump = spawnSync('python3', [path.join(__dirname, 'dump_val.py'), ...splitArgs], { stdio: 'inherit' });
    if (dump.status !== 0) throw new Error('dump_val.py failed');
    datasets.push({ name: splitArgs.length ? `val (recomputed${args.has('--include-synthetic') ? ' WITH synthetic' : ''} — not run13 split)` : 'val (run13 split, current labels)', rows: readJsonl(VAL_PATH) });
  }

  const { src: contentSrc, current } = patchedContentJs();
  const server = await startServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  await page.goto(`${origin}/harness.html`);
  await page.waitForFunction(() => window.__ready === true);
  await page.addScriptTag({ content: `window.chrome={storage:{local:{get:(k,cb)=>cb({}),set:(o,cb)=>cb&&cb()}},runtime:{sendMessage:(m,cb)=>cb&&cb(undefined),lastError:undefined,onMessage:{addListener:()=>{}}}};` });
  await page.addScriptTag({ content: fs.readFileSync(path.join(EXT_DIR, 'i18n.js'), 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync(path.join(EXT_DIR, 'exposure-log.js'), 'utf8') });
  await page.addScriptTag({ content: contentSrc });
  await page.addScriptTag({ content: `window.__toZeroShotShape = ${toZeroShotShapeSource().replace(/^function toZeroShotShape/, 'function')};` });
  await page.addScriptTag({ content: `window.__classifyOptions = ${classifyOptionsSource()};` });

  console.log(`[threshold-eval] loading model (${USE_HUB ? 'Hub: ' + HUB_MODEL_ID : 'local: ' + LOCAL_MODEL_DIR})...`);
  await page.evaluate((useHub) => window.__load(useHub), USE_HUB);

  // Score every row exactly as the worker does.
  for (const ds of datasets) {
    const scored = await page.evaluate(async (texts) => {
      const out = [];
      // Production cuts every segment to 500 characters before classifying (offscreen.js CLASSIFY_TEXT,
      // `.slice(0, 500)`); the classifier and the keyword path see only that part (R100).
      for (const full of texts) {
        const t = full.slice(0, 500);
        out.push(window.__toZeroShotShape(t, await window.__clf(t, window.__classifyOptions)));
      }
      return out;
    }, ds.rows.map((r) => r.text));
    ds.rows = ds.rows.map((r, i) => ({ text: r.text, label: r.label, subTags: r.sub_tags || [], notes: r.notes || '', full: scored[i] }));
  }

  // Judge rows with content.js's own functions under given thresholds.
  // Rows are stored in the page once per dataset (window.__rows) — the sweep calls this ~600 times.
  const judge = (rows, th) =>
    page.evaluate((th) => {
      FLAG_THRESHOLD = th.flag;
      HIGH_CONFIDENCE_THRESHOLD = th.high;
      NEUTRAL_MARGIN = th.margin;
      return window.__rows.map((r) => {
        const g = gamblingReadingOf(r);
        const qualifies = !!g.label && segmentQualifies(g.score, r.sequence, g.neutralScore);
        const confidence = !!g.label && segmentQualifies(g.score, '', g.neutralScore); // '' disables the keyword path
        return { qualifies, confidence, keywordOnly: qualifies && !confidence, solo: decideTextFlag([r]) !== null };
      });
    }, th);

  const variants = ['production'];
  const report = { generatedAt: new Date().toISOString(), model: USE_HUB ? HUB_MODEL_ID : `local ${MODEL_NAME} (int8)`, current, datasets: [] };
  const md = [];
  const log = (s = '') => { console.log(s); md.push(s); };
  log(`# Threshold evaluation — ${report.generatedAt.slice(0, 10)}`);
  log();
  log(`Model: ${report.model}. Current thresholds (read from content.js): FLAG ${current.flag}, HIGH ${current.high}, MARGIN ${current.margin}.`);
  log('Rows are single segments: "qualifies" = segmentQualifies() for any gambling label (counts toward the 2-segment page rule); "solo" = decideTextFlag([row]) flags on its own. Positive = gambling_operator or social_casino.');
  log('Scoring = the worker\'s call-time options (full softmax, P140); decisions = content.js, where a segment\'s score is 1 - P(non_gambling) (P141).');

  for (const ds of datasets) {
    const rows = ds.rows;
    await page.evaluate((r) => { window.__rows = r; }, rows.map(({ full }) => full));
    const dsReport = { name: ds.name, n: rows.length, rows: [], current: {}, sweep: {} };
    log();
    log(`## ${ds.name} — ${rows.length} rows (${['gambling_operator', 'social_casino', NEUTRAL].map((l) => `${l} ${rows.filter((r) => r.label === l).length}`).join(', ')})`);

    // argmax sanity check + P140 check (every row must carry all 3 labels)
    const argmaxCorrect = rows.filter((r) => r.full.labels[0] === r.label).length;
    const labelCounts = [...new Set(rows.map((r) => r.full.labels.length))];
    log(`- argmax accuracy: ${argmaxCorrect}/${rows.length}; labels per row: ${labelCounts.join('/')} (must be 3, P140)`);

    // 3-label classification (top label) — read this first when comparing models
    const tc = threeClass(rows);
    dsReport.threeClass = tc;
    log();
    log('### 3-label classification (top label)');
    log(`- accuracy ${fmt(tc.accuracy)}; macro P ${fmt(tc.macro.precision)} R ${fmt(tc.macro.recall)} F1 ${fmt(tc.macro.f1)} (over labels present in this set)`);
    log('| true \\ predicted | gambling_operator | non_gambling | social_casino | support | precision | recall | F1 |');
    log('|---|---|---|---|---|---|---|---|');
    for (const l of LABELS3) {
      const pc = tc.perClass[l];
      log(`| ${l} | ${LABELS3.map((p) => tc.confusion[l][p]).join(' | ')} | ${pc.support} | ${fmt(pc.precision)} | ${fmt(pc.recall)} | ${fmt(pc.f1)} |`);
    }

    // score distributions (full mode)
    log();
    log('### P(gambling) = 1 - P(non_gambling), per true label (row counts per bucket)');
    const buckets = range(0, 0.9, 0.1);
    log(`| true label | ${buckets.map((b) => `${b.toFixed(1)}-${(b + 0.1).toFixed(1)}`).join(' | ')} | median |`);
    log(`|---|${buckets.map(() => '---').join('|')}|---|`);
    for (const label of ['gambling_operator', 'social_casino', NEUTRAL]) {
      const vals = rows.filter((r) => r.label === label).map((r) => 1 - r.full.scores[r.full.labels.indexOf(NEUTRAL)]).sort((a, b) => a - b);
      const counts = buckets.map((b, i) => vals.filter((v) => v >= b && (i === buckets.length - 1 ? v <= 1 : v < b + 0.1)).length);
      log(`| ${label} | ${counts.join(' | ')} | ${vals.length ? fmt(vals[Math.floor(vals.length / 2)]) : '-'} |`);
    }

    // current thresholds
    log();
    log('### Current thresholds');
    const judged = {};
    for (const v of variants) {
      judged[v] = await judge(rows, current);
      const merged = rows.map((r, i) => ({ label: r.label, subTags: r.subTags, ...judged[v][i] }));
      const q = prf(merged, 'qualifies'), s = prf(merged, 'solo');
      const posQual = merged.filter((r) => isPositive(r.label) && r.qualifies);
      dsReport.current[v] = { qualifies: q, solo: s };
      log(`- ${v}: qualifies ${fmtPrf(q)}`);
      log(`  ${' '.repeat(v.length)}  solo      ${fmtPrf(s)}`);
      log(`  ${' '.repeat(v.length)}  true positives by path: confidence ${posQual.filter((r) => r.confidence).length}, keyword-only ${posQual.filter((r) => r.keywordOnly).length}; false positives keyword-only ${merged.filter((r) => !isPositive(r.label) && r.keywordOnly).length}`);
      // gambling_news / anti_gambling rows are labeled non_gambling but ARE gambling-related text, so
      // how many false positives they account for is a labeling-policy question, not only a model one.
      const fpTags = {};
      merged.filter((r) => !isPositive(r.label) && r.solo).forEach((r) => { const k = r.subTags.join('+') || 'untagged'; fpTags[k] = (fpTags[k] || 0) + 1; });
      log(`  ${' '.repeat(v.length)}  solo false positives by sub_tag: ${Object.entries(fpTags).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
      for (const label of ['gambling_operator', 'social_casino']) {
        const sub = merged.filter((r) => r.label === label);
        log(`  ${' '.repeat(v.length)}  ${label} recall: qualifies ${sub.filter((r) => r.qualifies).length}/${sub.length}, solo ${sub.filter((r) => r.solo).length}/${sub.length}`);
      }
    }

    // sweep
    log();
    log('### Sweep (FLAG x HIGH x MARGIN, HIGH >= FLAG) — top 5 distinct outcomes by F1');
    log('Ties (same tp/fp/fn/tn) are collapsed to the setting closest to the current thresholds. With HIGH >= 0.75 the');
    log('margin cannot bind: a gambling score >= 0.75 leaves neutral <= 0.25, a gap of >= 0.5.');
    for (const v of variants) {
      const results = [];
      for (const flag of SWEEP.flag) for (const high of SWEEP.high) {
        if (high < flag) continue;
        for (const margin of SWEEP.margin) {
          const th = { flag, high, margin };
          const j = await judge(rows, th);
          const merged = rows.map((r, i) => ({ label: r.label, ...j[i] }));
          results.push({ th, qualifies: prf(merged, 'qualifies'), solo: prf(merged, 'solo') });
        }
      }
      dsReport.sweep[v] = results;
      const distance = (th) => Math.abs(th.flag - current.flag) + Math.abs(th.high - current.high) + Math.abs(th.margin - current.margin);
      for (const key of ['qualifies', 'solo']) {
        const sorted = [...results].sort((a, b) => b[key].f1 - a[key].f1 || b[key].precision - a[key].precision || distance(a.th) - distance(b.th));
        const seen = new Set();
        const top = [];
        for (const r of sorted) {
          const sig = `${r[key].tp}/${r[key].fp}/${r[key].fn}`;
          if (seen.has(sig)) continue;
          seen.add(sig);
          top.push(r);
          if (top.length === 5) break;
        }
        log(`- ${v} / ${key}:`);
        top.forEach((t) => log(`    FLAG ${t.th.flag} HIGH ${t.th.high} MARGIN ${t.th.margin}: ${fmtPrf(t[key])}`));
        // Best F1 that does not lose precision vs the current thresholds (a false flag costs trust).
        const base = dsReport.current[v][key];
        const safe = sorted.find((r) => r[key].precision >= base.precision - 1e-9);
        if (safe) log(`    best with precision >= current (${fmt(base.precision)}): FLAG ${safe.th.flag} HIGH ${safe.th.high} MARGIN ${safe.th.margin}: ${fmtPrf(safe[key])}`);
      }
      // one-at-a-time around the current values
      for (const [key, grid] of Object.entries(SWEEP)) {
        const line = grid
          .filter((x) => key !== 'high' || x >= current.flag)
          .filter((x) => key !== 'flag' || x <= current.high)
          .map((x) => {
            const hit = results.find((r) => Object.keys(current).every((k) => (k === key ? r.th[k] === x : r.th[k] === current[k])));
            return hit ? `${x}: ${fmt(hit.solo.precision)}/${fmt(hit.solo.recall)}` : null;
          })
          .filter(Boolean)
          .join('  ');
        log(`    vary ${key} only (solo P/R): ${line}`);
      }
    }

    // every misclassified row under the current thresholds
    log();
    log('### Misclassified rows at current thresholds (qualifies != truth)');
    for (const v of variants) {
      const bad = rows.map((r, i) => ({ r, j: judged[v][i] })).filter(({ r, j }) => j.qualifies !== isPositive(r.label));
      log(`- ${v}: ${bad.length} row(s)`);
      bad.forEach(({ r, j }) => {
        const scores = r.full.labels.map((l, i) => `${l.split('_')[0]} ${fmt(r.full.scores[i])}`).join(', ');
        log(`    [${j.qualifies ? 'FP' : 'FN'}] true ${r.label}${r.subTags.length ? ' (' + r.subTags.join('+') + ')' : ''}; scores: ${scores}; ${j.qualifies ? (j.keywordOnly ? 'keyword path' : 'confidence path') : 'no path'}${j.solo ? '; SOLO' : ''} — "${snippet(r.text)}"`);
      });
    }

    dsReport.rows = rows.map((r, i) => ({ ...r, judged: Object.fromEntries(variants.map((v) => [v, judged[v][i]])) }));
    report.datasets.push(dsReport);
  }

  await browser.close();
  server.close();
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  log();
  log(`Runtime: ${secs} s.`);
  // The production model keeps the plain names; a --model-dir model and a --val-file get their own.
  const suffix = [MODEL_NAME || '', VAL_FILE ? path.basename(VAL_FILE, '.jsonl') : ''].filter(Boolean).join('.');
  const base = suffix ? `.${suffix}` : '';
  fs.writeFileSync(path.join(OUT_DIR, `report${base}.md`), md.join('\n') + '\n');
  fs.writeFileSync(path.join(OUT_DIR, `results${base}.json`), JSON.stringify(report, null, 1));
  console.log(`[threshold-eval] wrote ${path.join(OUT_DIR, `report${base}.md`)} and results${base}.json`);
})().catch((err) => {
  console.error('[threshold-eval] failed:', err);
  process.exit(1);
});
