#!/usr/bin/env python3
"""Writes run13_smooth's validation split to out/val.jsonl, with each row's CURRENT label.

Membership is frozen in training/data/run13_val_split.json (the 456 texts of run13's split).
Recomputing the split is not enough any more: train.py's stratified_group_split() depends on the
labels, and the R90 relabel (docs/label_policy.txt) moved 79 rows in or out of a recomputed val
set, some of which run13 was trained on. The frozen list was taken from the split verified
2026-09-26 (train 1,311 rows = 82 steps/epoch at batch 16, as in run13's trainer_state.json; fp32
val f1_macro 0.6886564572849027 = run13's recorded best_metric). Rows translated in R90 are matched
by the original text kept in their notes.
--resplit recomputes the split with train.py's own code on the current data (without synthetic_*);
--include-synthetic also adds synthetic_*.jsonl. Both describe what a NEW train.py run would use,
not run13's split. Stdlib only (train.py imports its ML deps lazily), so plain python3 works.

Usage: python3 training/threshold_eval/dump_val.py [--resplit] [--include-synthetic]
"""
import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent))
import train  # noqa: E402

OUT_PATH = HERE / 'out' / 'val.jsonl'
FROZEN_PATH = train.DATA_DIR / 'run13_val_split.json'
ORIGINAL_MARKER = 'original: '


def original_text(row):
    # R90 translations append `original: "<json string>"` to notes.
    notes = row.get('notes') or ''
    i = notes.rfind(ORIGINAL_MARKER)
    if i == -1:
        return None
    try:
        return json.loads(notes[i + len(ORIGINAL_MARKER):])
    except ValueError:
        return None


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--resplit', action='store_true', help="recompute the split on current data (NOT run13's split)")
    p.add_argument('--include-synthetic', action='store_true', help="with --resplit semantics, include synthetic_*.jsonl")
    args = p.parse_args(argv)
    resplit = args.resplit or args.include_synthetic

    rows = train.load_training_rows(train.DATA_DIR, include_synthetic=args.include_synthetic)

    if resplit:
        train_rows, val_rows = train.stratified_group_split(rows, train.DEFAULT_VAL_FRACTION, train.DEFAULT_SEED)
        summary = f'train {len(train_rows)} / val {len(val_rows)} rows (recomputed, {"with" if args.include_synthetic else "without"} synthetic)'
    else:
        frozen = set(json.loads(FROZEN_PATH.read_text(encoding='utf-8'))['texts'])
        val_rows = [r for r in rows if r['text'] in frozen or original_text(r) in frozen]
        summary = f'val {len(val_rows)} of {len(frozen)} frozen run13 rows found (the rest were deleted from the data)'

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with OUT_PATH.open('w', encoding='utf-8') as f:
        for r in val_rows:
            f.write(json.dumps({'text': r['text'], 'label': r['label'], 'sub_tags': r.get('sub_tags') or [], 'notes': r.get('notes', '')}, ensure_ascii=False) + '\n')
    print(f'[dump_val] {summary} -> {OUT_PATH}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
