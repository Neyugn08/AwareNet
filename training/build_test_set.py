#!/usr/bin/env python3
"""Builds the frozen, site-level TEST set, training/data/test_set.jsonl (R100).

Why: every earlier "held-out" set was the overlap of several models' validation splits and shrank
to 248 rows from only 12 sites (2 social_casino sites), so one site swung the results. The test set
is carved ONCE by site and never trained on: train.py excludes every test site's rows (all of them,
also the rows above the per-site cap) plus near-duplicates of test rows.

Design:
- Whole sites (group_key hostname) are picked per label, at random within the stated kinds, so
  the set covers many sites: TARGET_SITES below.
- At most MAX_ROWS_PER_SITE rows per site (sampled per label, so a mixed site keeps its mix), so no
  site dominates. Rows without a hostname (AG News, hand-written hard negatives, synthetic data) are
  not test candidates: they are training aids, not real captures.
- Labels are frozen as they are (user decision 2026-09-28); reviewed:false rows are counted in the
  build report so the test score's label reliability is visible.
- Deterministic (SEED); re-running reproduces the same file. Change it only on purpose: models
  trained before a change are no longer comparable on it.

Usage: python3 training/build_test_set.py [--dry-run]
"""
import argparse
import json
import random
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import train  # noqa: E402

OUT_PATH = train.DATA_DIR / 'test_set.jsonl'
SEED = 2026
MAX_ROWS_PER_SITE = 10
MIN_ROWS_PER_SITE = 3
# Number of sites picked by their DOMINANT label (the label with most rows on that site).
TARGET_SITES = {'social_casino': 6, 'gambling_operator': 15, 'non_gambling': 20}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--dry-run', action='store_true', help='print the selection, write nothing')
    args = p.parse_args(argv)

    # Candidates: every real capture with a hostname, test file itself excluded (it may already exist).
    rows = [r for r in train.load_training_rows(train.DATA_DIR, include_synthetic=False, exclude_test=False)
            if not train.group_key(r).startswith('text:')]
    by_site = defaultdict(list)
    for r in rows:
        by_site[train.group_key(r)].append(r)
    dominant = {h: Counter(r['label'] for r in rs).most_common(1)[0][0] for h, rs in by_site.items()}

    rng = random.Random(SEED)
    chosen = []
    for label, n in TARGET_SITES.items():
        pool = sorted(h for h, rs in by_site.items() if dominant[h] == label and len(rs) >= MIN_ROWS_PER_SITE)
        rng.shuffle(pool)
        chosen += pool[:n]

    test = []
    for h in chosen:
        rs = by_site[h]
        per_label = defaultdict(list)
        for r in rs:
            per_label[r['label']].append(r)
        # Keep the site's label mix: allocate the cap proportionally, at least 1 row per present label.
        take = []
        for label, lrs in per_label.items():
            k = max(1, round(MAX_ROWS_PER_SITE * len(lrs) / len(rs)))
            rng.shuffle(lrs)
            take += lrs[:k]
        test += take[:MAX_ROWS_PER_SITE]

    labels = Counter(r['label'] for r in test)
    sites_per_label = {l: len({train.group_key(r) for r in test if r['label'] == l}) for l in train.LABELS}
    unreviewed = sum(1 for r in test if not r.get('reviewed'))
    print(f'[test-set] {len(test)} rows from {len(chosen)} sites; labels {dict(labels)}; '
          f'sites per label {sites_per_label}; reviewed:false {unreviewed}')
    for h in chosen:
        c = Counter(r['label'] for r in test if train.group_key(r) == h)
        print(f'  {h:34} {dict(c)}')
    if args.dry_run:
        return 0
    with OUT_PATH.open('w', encoding='utf-8') as f:
        for r in test:
            f.write(json.dumps({'text': r['text'], 'label': r['label'], 'sub_tags': r.get('sub_tags') or [],
                                'reviewed': bool(r.get('reviewed')), 'labeled_by': r.get('labeled_by'),
                                'notes': r.get('notes', '')}, ensure_ascii=False) + '\n')
    print(f'[test-set] wrote {OUT_PATH}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
