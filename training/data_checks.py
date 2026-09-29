#!/usr/bin/env python3
"""Pre-training data checks: leakage, validation-split and evaluation-set problems (R104).

train.py runs every check before training AND before --dry-run; if any check FAILS, training does
not start and each failed check is listed with its problems. There is no bypass flag on purpose:
fix the data (or, for a check that is wrong, the check) instead. WARNINGS are printed but do not
block (things worth knowing that are legitimate, e.g. unreviewed evaluation labels).

Why these checks (docs/improvements.txt 1.7): most of this project's evaluation troubles came from
validation — a seed row trained on, test sites trained on through another subdomain (about.olg.ca vs
www.olg.ca, R103), val built from 2 social_casino sites, a 500-char production cut the training and
evaluation code did not apply.

Usage: python3 training/data_checks.py [--exclude-synthetic] [--val-fraction F] [--split-seed N]
(run automatically by train.py with the same split settings it is about to train with).
"""
from __future__ import annotations

import argparse
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import train  # noqa: E402

REPO = HERE.parent
OFFSCREEN_JS = REPO / 'extension' / 'offscreen.js'
EVALUATE_JS = HERE / 'threshold_eval' / 'evaluate.js'
REGRESSION_PATH = train.DATA_DIR / 'regression_realsite_fp.jsonl'
REFERENCE_PATH = train.DATA_DIR / 'reference_ambiguous.jsonl'  # D13: reference-only, never trained/tested on

KNOWN_SUB_TAGS = {'gambling_news', 'anti_gambling'}
NEAR_DUP_JACCARD = train.EVAL_NEAR_DUP_JACCARD  # the same bar train.py's guard uses
MIN_VAL_ROWS_PER_LABEL = 15   # below this a per-class F1 moves by >0.05 per row
MIN_VAL_SITES_PER_LABEL = 3   # R100: val social_casino was 2 sites, one of them 20 of 25 rows
MAX_TEST_ROWS_PER_SITE = 10   # build_test_set.MAX_ROWS_PER_SITE


@dataclass
class Context:
    """Everything the checks look at. Built from the data files by build_context(); unit tests
    build it by hand."""
    training_rows: list[dict]              # what train.py would train+validate on (guards applied)
    train_rows: list[dict]
    val_rows: list[dict]
    seed_rows: list[dict]
    test_rows: list[dict]
    regression_rows: list[dict]
    source_files: dict[str, list[dict]] = field(default_factory=dict)  # file name -> raw rows
    reference_rows: list[dict] = field(default_factory=list)  # D13 reference_ambiguous.jsonl
    val_fraction: float = train.DEFAULT_VAL_FRACTION
    split_seed: int = train.DEFAULT_SEED
    offscreen_js: str | None = None
    evaluate_js: str | None = None


def _norm(text: str) -> str:
    return ' '.join((text or '').split()).lower()


def _tokens(text: str) -> frozenset:
    return frozenset(re.findall(r'[a-z0-9]+', (text or '')[:train.PRODUCTION_CHAR_CAP].lower()))


def _domain(row: dict) -> str:
    return train.site_domain(train.group_key(row))


def _is_site(domain: str) -> bool:
    return not domain.startswith('text:')


def _near_duplicates(rows_a: list[dict], rows_b: list[dict], threshold: float) -> list[tuple]:
    """(jaccard, row_a, row_b) for every pair at or above threshold. Rows with < 3 tokens are
    skipped: 1-2 word fragments match by chance."""
    b_tokens = [(t, r) for r in rows_b if len(t := _tokens(r['text'])) >= 3]
    hits = []
    for a in rows_a:
        ta = _tokens(a['text'])
        if len(ta) < 3:
            continue
        for tb, b in b_tokens:
            j = len(ta & tb) / len(ta | tb)
            if j >= threshold:
                hits.append((round(j, 2), a, b))
    return hits


def _short(row: dict, n: int = 70) -> str:
    return repr(' '.join(row['text'].split())[:n])


# ---------------------------------------------------------------- checks (return problem strings)

def check_schema(ctx: Context) -> list[str]:
    """Every row of every data file has text, a known label, and valid sub_tags. train.py silently
    drops malformed rows; this makes them visible instead."""
    problems = []
    for name, rows in ctx.source_files.items():
        for i, r in enumerate(rows, 1):
            text, label, tags = r.get('text'), r.get('label'), r.get('sub_tags') or []
            if not isinstance(text, str) or not text.strip():
                problems.append(f'{name} row {i}: empty or missing text')
            if label not in train.LABELS:
                problems.append(f'{name} row {i}: unknown label {label!r}')
            unknown = set(tags) - KNOWN_SUB_TAGS
            if unknown:
                problems.append(f'{name} row {i}: unknown sub_tag(s) {sorted(unknown)}')
            if tags and label != 'non_gambling':
                problems.append(f'{name} row {i}: sub_tags on a {label} row (label_policy: non_gambling only)')
    return problems


def check_no_conflicting_labels(ctx: Context) -> list[str]:
    """The same text never carries two labels anywhere (training files and evaluation sets)."""
    seen = defaultdict(set)
    where = defaultdict(set)
    for name, rows in ctx.source_files.items():
        for r in rows:
            key = _norm(r.get('text'))
            if key:
                seen[key].add(r.get('label'))
                where[key].add(name)
    return [f'{sorted(labels)} in {sorted(where[k])}: {k[:70]!r}' for k, labels in seen.items() if len(labels) > 1]


def check_eval_sets_present(ctx: Context) -> list[str]:
    """seed (acceptance test), test set (reported numbers) and regression set exist; the test set
    covers all three labels."""
    problems = []
    for name, rows in (('seed.jsonl', ctx.seed_rows), ('test_set.jsonl', ctx.test_rows),
                       ('regression_realsite_fp.jsonl', ctx.regression_rows)):
        if not rows:
            problems.append(f'{name} is missing or empty')
    missing = set(train.LABELS) - {r['label'] for r in ctx.test_rows}
    if ctx.test_rows and missing:
        problems.append(f'test_set.jsonl has no row of label(s) {sorted(missing)}')
    return problems


def check_acceptance_anchors(ctx: Context) -> list[str]:
    """The TT anchor rows (MySydney, LUCKY88) are in seed.jsonl with their expected labels."""
    problems = []
    for anchor in train.ACCEPTANCE_ANCHORS:
        hits = [r for r in ctx.seed_rows if anchor['notes_contains'] in (r.get('notes') or '')]
        if len(hits) != 1:
            problems.append(f"{anchor['description']}: {len(hits)} seed row(s) match (need exactly 1)")
        elif hits[0]['label'] != anchor['expect_label']:
            problems.append(f"{anchor['description']}: labeled {hits[0]['label']}, expected {anchor['expect_label']}")
    return problems


def check_site_keys_resolve(ctx: Context) -> list[str]:
    """Every row whose notes carry a source URL is grouped by its site, not as a lone text row.
    Without this, site-level splitting and test-site exclusion silently stop working (R107: a
    rule-code prefix in notes made group_key miss every URL)."""
    problems = []
    for name, rows in ctx.source_files.items():
        for i, r in enumerate(rows, 1):
            if re.search(r'https?://', r.get('notes') or '') and train.group_key(r).startswith('text:'):
                problems.append(f'{name} row {i}: notes have a URL but the row has no site key: {(r.get("notes") or "")[:80]!r}')
    return problems


def check_no_test_site_in_training(ctx: Context) -> list[str]:
    """No training/val row comes from a test-set site, compared by registrable domain (R103)."""
    test_domains = {_domain(r) for r in ctx.test_rows if _is_site(_domain(r))}
    hits = Counter(_domain(r) for r in ctx.training_rows if _domain(r) in test_domains)
    return [f'{d}: {n} training row(s) from a test-set site' for d, n in hits.items()]


def check_no_eval_text_in_training(ctx: Context) -> list[str]:
    """No training/val row equals or near-duplicates (token Jaccard >= 0.8, first 500 chars) a
    seed, test or regression row."""
    problems = []
    for name, eval_rows in (('seed', ctx.seed_rows), ('test', ctx.test_rows), ('regression', ctx.regression_rows),
                            ('reference', ctx.reference_rows)):
        eval_texts = {_norm(r['text']) for r in eval_rows}
        for r in ctx.training_rows:
            if _norm(r['text']) in eval_texts:
                problems.append(f'exact {name} row in training: {_short(r)}')
        for j, a, b in _near_duplicates(ctx.training_rows, eval_rows, NEAR_DUP_JACCARD):
            if _norm(a['text']) != _norm(b['text']):
                problems.append(f'near-duplicate ({j}) of a {name} row in training: {_short(a)} ~ {_short(b)}')
    return problems


def check_eval_sets_disjoint(ctx: Context) -> list[str]:
    """seed, test and regression share no rows or near-duplicates: each must measure something the
    others don't, and the test set must not contain the acceptance-test rows."""
    problems = []
    sets = (('seed', ctx.seed_rows), ('test', ctx.test_rows), ('regression', ctx.regression_rows),
            ('reference', ctx.reference_rows))
    for i, (na, ra) in enumerate(sets):
        for nb, rb in sets[i + 1:]:
            for j, a, b in _near_duplicates(ra, rb, NEAR_DUP_JACCARD):
                problems.append(f'{na} ~ {nb} ({j}): {_short(a)} ~ {_short(b)}')
    return problems


def check_test_set_integrity(ctx: Context) -> list[str]:
    """The frozen test set keeps its design: <= 10 rows per site, no duplicate texts."""
    problems = []
    per_site = Counter(_domain(r) for r in ctx.test_rows)
    problems += [f'{d}: {n} test rows (max {MAX_TEST_ROWS_PER_SITE})' for d, n in per_site.items()
                 if _is_site(d) and n > MAX_TEST_ROWS_PER_SITE]
    dup = [t for t, n in Counter(_norm(r['text']) for r in ctx.test_rows).items() if n > 1]
    problems += [f'duplicate test text: {t[:70]!r}' for t in dup]
    return problems


def check_split_no_site_overlap(ctx: Context) -> list[str]:
    """No site (registrable domain) has rows in both train and val."""
    shared = ({_domain(r) for r in ctx.train_rows} & {_domain(r) for r in ctx.val_rows})
    return [f'{d} is in both train and val' for d in sorted(shared) if _is_site(d)]


def check_split_no_text_overlap(ctx: Context) -> list[str]:
    """No text appears in both train and val."""
    shared = {_norm(r['text']) for r in ctx.train_rows} & {_norm(r['text']) for r in ctx.val_rows}
    return [f'in both train and val: {t[:70]!r}' for t in sorted(shared)]


def check_split_covers_labels(ctx: Context) -> list[str]:
    """Every label is in train, and in val with enough rows and sites to be measured (R100)."""
    problems = []
    for label in train.LABELS:
        if not any(r['label'] == label for r in ctx.train_rows):
            problems.append(f'{label}: no training rows')
        rows = [r for r in ctx.val_rows if r['label'] == label]
        sites = {_domain(r) for r in rows}
        if len(rows) < MIN_VAL_ROWS_PER_LABEL:
            problems.append(f'{label}: {len(rows)} val rows (min {MIN_VAL_ROWS_PER_LABEL})')
        if len(sites) < MIN_VAL_SITES_PER_LABEL:
            problems.append(f'{label}: {len(sites)} val sites (min {MIN_VAL_SITES_PER_LABEL})')
    return problems


def check_split_site_cap(ctx: Context) -> list[str]:
    """No single site carries more of a label's val rows than the split's per-label cap (R100)."""
    total = Counter(r['label'] for r in ctx.training_rows)
    problems = []
    for label in train.LABELS:
        cap = max(train.MAX_GROUP_VAL_FLOOR, train.MAX_GROUP_VAL_SHARE * total[label] * ctx.val_fraction)
        per_site = Counter(_domain(r) for r in ctx.val_rows if r['label'] == label)
        problems += [f'{label}: {d} has {n} val rows (cap {cap:.0f})' for d, n in per_site.items()
                     if _is_site(d) and n > cap]
    return problems


def check_split_deterministic(ctx: Context) -> list[str]:
    """The same data and split seed give the same split (runs are comparable and reproducible)."""
    import contextlib, io
    with contextlib.redirect_stdout(io.StringIO()):
        a = train.stratified_group_split(ctx.training_rows, ctx.val_fraction, ctx.split_seed)[1]
        b = train.stratified_group_split(ctx.training_rows, ctx.val_fraction, ctx.split_seed)[1]
    return [] if [r['text'] for r in a] == [r['text'] for r in b] else ['two splits with the same seed differ']


def check_char_cap_matches_production(ctx: Context) -> list[str]:
    """Training and the evaluator cut text at the same length as production (offscreen.js)."""
    # The exact cut statements; if either is rewritten, this fails loudly rather than passing blind.
    patterns = (('extension/offscreen.js', ctx.offscreen_js, r"\(raw \|\| ''\)\.slice\(0,\s*(\d+)\)"),
                ('threshold_eval/evaluate.js', ctx.evaluate_js, r'full\.slice\(0,\s*(\d+)\)'))
    problems = []
    for name, src, pattern in patterns:
        if src is None:
            problems.append(f'{name} not found')
            continue
        caps = {int(n) for n in re.findall(pattern, src)}
        if caps != {train.PRODUCTION_CHAR_CAP}:
            problems.append(f'{name}: segment cut {sorted(caps) or "not found"}, train.PRODUCTION_CHAR_CAP is {train.PRODUCTION_CHAR_CAP}')
    return problems


CHECKS = [
    check_schema,
    check_no_conflicting_labels,
    check_eval_sets_present,
    check_acceptance_anchors,
    check_site_keys_resolve,
    check_no_test_site_in_training,
    check_no_eval_text_in_training,
    check_eval_sets_disjoint,
    check_test_set_integrity,
    check_split_no_site_overlap,
    check_split_no_text_overlap,
    check_split_covers_labels,
    check_split_site_cap,
    check_split_deterministic,
    check_char_cap_matches_production,
]


# ---------------------------------------------------------------- warnings (never block)

def warnings_for(ctx: Context) -> list[str]:
    out = []
    seed_sites = {_domain(r) for r in ctx.seed_rows if _is_site(_domain(r))}
    for name, rows in (('test', ctx.test_rows), ('training', ctx.training_rows)):
        shared = sorted(seed_sites & {_domain(r) for r in rows})
        if shared:
            out.append(f'seed.jsonl shares site(s) with {name}: {shared} (seed is a sanity check only)')
    for name, rows in (('test', ctx.test_rows), ('seed', ctx.seed_rows)):
        n = sum(1 for r in rows if not r.get('reviewed'))
        if n:
            out.append(f'{n} of {len(rows)} {name} rows are reviewed:false (label reliability)')
    cross = [(j, a, b) for j, a, b in _near_duplicates(ctx.train_rows, ctx.val_rows, NEAR_DUP_JACCARD)
             if _domain(a) != _domain(b)]
    if cross:
        pairs = sorted({(_domain(a), _domain(b)) for _, a, b in cross})
        out.append(f'{len(cross)} train/val near-duplicate pair(s) across different sites (shared templates; val '
                   f'slightly optimistic): {pairs[:6]}{" ..." if len(pairs) > 6 else ""}')
    return out


# ---------------------------------------------------------------- running

def build_context(data_dir: Path = train.DATA_DIR, include_synthetic: bool = True,
                  val_fraction: float = train.DEFAULT_VAL_FRACTION, split_seed: int = train.DEFAULT_SEED) -> Context:
    import contextlib, io
    with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
        training_rows = train.load_training_rows(data_dir, include_synthetic=include_synthetic)
        train_rows, val_rows = train.stratified_group_split(training_rows, val_fraction, split_seed)
    files = [data_dir / 'contributed.jsonl']
    for glob in (train.PUBLIC_CORPUS_GLOB, train.HARD_NEGATIVE_GLOB) + ((train.SYNTHETIC_GLOB,) if include_synthetic else ()):
        files += sorted(data_dir.glob(glob))
    eval_paths = {'seed.jsonl': train.SEED_PATH, 'test_set.jsonl': train.TEST_SET_PATH,
                  'regression_realsite_fp.jsonl': REGRESSION_PATH, 'reference_ambiguous.jsonl': REFERENCE_PATH}
    load = lambda p: train.load_jsonl(p) if p.exists() else []
    source_files = {p.name: load(p) for p in files}
    source_files.update({n: load(p) for n, p in eval_paths.items()})
    read = lambda p: p.read_text(encoding='utf-8') if p.exists() else None
    return Context(training_rows=training_rows, train_rows=train_rows, val_rows=val_rows,
                   seed_rows=source_files['seed.jsonl'], test_rows=source_files['test_set.jsonl'],
                   regression_rows=source_files['regression_realsite_fp.jsonl'], source_files=source_files,
                   reference_rows=source_files['reference_ambiguous.jsonl'],
                   val_fraction=val_fraction, split_seed=split_seed,
                   offscreen_js=read(OFFSCREEN_JS), evaluate_js=read(EVALUATE_JS))


def run_checks(ctx: Context, out=sys.stdout) -> bool:
    """Runs every check, prints a report, returns True when all pass."""
    failed = {}
    docs = {c.__name__.removeprefix('check_'): ' '.join(c.__doc__.split()) for c in CHECKS}
    for check in CHECKS:
        try:
            problems = check(ctx)
        except Exception as err:  # a crashing check is a failure, not a pass
            problems = [f'check crashed: {type(err).__name__}: {err}']
        name = check.__name__.removeprefix('check_')
        print(f"[data-checks] {'PASS' if not problems else 'FAIL'}  {name}", file=out)
        if problems:
            failed[name] = problems
    try:
        warnings = warnings_for(ctx)
    except Exception as err:  # warnings never block, but must not hide the check report either
        warnings = [f'warnings could not be computed: {type(err).__name__}: {err}']
    for w in warnings:
        print(f'[data-checks] WARN  {w}', file=out)
    if failed:
        print(f'\n[data-checks] {len(failed)} of {len(CHECKS)} check(s) FAILED — training will not start:', file=out)
        for name, problems in failed.items():
            print(f'  {name} ({len(problems)} problem(s)): {docs[name]}', file=out)
            for p in problems[:10]:
                print(f'    - {p}', file=out)
            if len(problems) > 10:
                print(f'    ... and {len(problems) - 10} more', file=out)
        return False
    print(f'[data-checks] all {len(CHECKS)} checks passed.', file=out)
    return True


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--data-dir', type=Path, default=train.DATA_DIR)
    p.add_argument('--exclude-synthetic', action='store_true')
    p.add_argument('--val-fraction', type=float, default=train.DEFAULT_VAL_FRACTION)
    p.add_argument('--split-seed', type=int, default=train.DEFAULT_SEED)
    a = p.parse_args(argv)
    ctx = build_context(a.data_dir, not a.exclude_synthetic, a.val_fraction, a.split_seed)
    return 0 if run_checks(ctx) else 1


if __name__ == '__main__':
    sys.exit(main())
