#!/usr/bin/env python3
"""train.py — fine-tunes the English gambling-content classifier (Initiative 1,
docs/new_feature_plan.txt). Full design: docs/classifier_training_pipeline.txt.

Data flow:
  training/data/contributed.jsonl  -> group-split by site -> train / val
  training/data/seed.jsonl         -> NEVER trained on; held out as a fixed acceptance-test set
                                       (docs/improvements.txt root cause TT: MySydney must not
                                       qualify on confidence, LUCKY88 must)

Usage (see training/requirements-train.txt for a local venv setup that actually worked, RTX 5060):
  python train.py --dry-run                 # data-only checks, no torch/transformers needed
  python train.py                            # real training (~30s/4 epochs on an RTX 5060 laptop GPU)
  python train.py --model-name distilbert-base-uncased --epochs 4 --output-dir checkpoints/run1

RUN LOCALLY (R73, 2026-09-22, RTX 5060 Laptop GPU, 8GB VRAM): real training completed, checkpoint
saved, acceptance test executed against the held-out seed.jsonl. Full results in
docs/classifier_training_pipeline.txt section 1 and docs/changes.txt — short version: LUCKY88
reliably passes with decent-to-high confidence; MySydney reliably still fails (the model leans
gambling_operator on it, though the margin narrows with more training). At the current ~500-row
data volume this is expected, not a bug in the pipeline — see the design doc's known limitations.
The Kaggle notebook (training/kaggle_train.ipynb) path is no longer the only way to train; it
remains unbuilt and is now optional.
"""
from __future__ import annotations

import argparse
import json
import math
import random
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlparse

DATA_DIR = Path(__file__).parent / 'data'
CONTRIBUTED_PATH = DATA_DIR / 'contributed.jsonl'
# Public-corpus negative bootstrap (new_feature_plan.txt Initiative 1 item b, R74:
# build_public_corpus.py / public_corpus_agnews.jsonl) and the promotional/chunk-dilution
# hard-negative buckets (item b, R76: build_hard_negative_promotional.py,
# hard_negative_promotional.jsonl, hard_negative_chunk_dilution.jsonl) land here; loaded if
# present, silently skipped otherwise.
PUBLIC_CORPUS_GLOB = 'public_corpus_*.jsonl'
HARD_NEGATIVE_GLOB = 'hard_negative_*.jsonl'
# Hand-written synthetic minority-class volume (R82: synthetic_social_casino.jsonl, 194 rows —
# social_casino's own real-data volume/diversity shortfall, not a boundary/near-miss case like the
# hard_negative_* files, hence a separate glob). Checked to have zero text overlap with seed.jsonl
# before being written.
SYNTHETIC_GLOB = 'synthetic_*.jsonl'
# Never trained on — see the module docstring and run_acceptance_test().
SEED_PATH = DATA_DIR / 'seed.jsonl'

# Canonical label order: alphabetical, arbitrary but FIXED — this order becomes the model's
# id2label/label2id in config.json. classifier-worker.js's integration diff (new_feature_plan.txt)
# must read labels from that config, not hardcode this list a second time.
LABELS = ['gambling_operator', 'non_gambling', 'social_casino']
LABEL_TO_ID = {label: i for i, label in enumerate(LABELS)}

DEFAULT_MODEL_NAME = 'distilbert-base-uncased'  # matches new_feature_plan.txt's stated choice
# Untuned placeholder, same spirit as every other threshold in this project (see
# docs/improvements.txt's standing caveat). Production truncates classifier input to ~500 source
# characters before translation (offscreen.js CLASSIFY_TEXT); 256 sub-word tokens comfortably
# covers translated English text of that length for the bulk of segments, per the word-count
# distribution measured over contributed.jsonl (gambling_operator median 36 words, social_casino
# up to 331). Longer segments are truncated at training AND inference time the same way, so the
# mismatch is consistent, not a train/serve skew.
DEFAULT_MAX_LENGTH = 256
DEFAULT_VAL_FRACTION = 0.2
DEFAULT_SEED = 42

# The two acceptance-test anchor pairs from docs/improvements.txt (root cause TT) /
# docs/new_feature_plan.txt. Matched by the `notes` field (stable across seed.jsonl edits; matching
# by exact text would break if the wording is tightened after a human review pass).
ACCEPTANCE_ANCHORS = [
    {
        'notes_contains': 'reconstruct root cause TT (the original captured phrase',
        'expect_label': 'non_gambling',
        'must_not_label': None,
        'description': 'MySydney — must NOT qualify as gambling on confidence alone',
    },
    {
        'notes_contains': 'reconstruct the LUCKY88 root-cause-TT example',
        'expect_label': 'gambling_operator',
        'must_not_label': None,
        'description': 'LUCKY88 — SHOULD qualify as gambling_operator on confidence alone',
    },
]


def load_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    with path.open('r', encoding='utf-8') as f:
        for line_no, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as err:
                raise ValueError(f'{path}:{line_no}: invalid JSON ({err})') from err
    return rows


def load_training_rows(data_dir: Path, include_synthetic: bool = True) -> list[dict]:
    """contributed.jsonl + any public_corpus_*.jsonl + any hard_negative_*.jsonl + any
    synthetic_*.jsonl (unless include_synthetic=False — run13_smooth, the production model, was
    trained without them), validated and de-duplicated by exact text. Excludes seed.jsonl on purpose
    (see module docstring)."""
    rows = load_jsonl(data_dir / 'contributed.jsonl')
    for path in sorted(data_dir.glob(PUBLIC_CORPUS_GLOB)):
        rows.extend(load_jsonl(path))
    for path in sorted(data_dir.glob(HARD_NEGATIVE_GLOB)):
        rows.extend(load_jsonl(path))
    if include_synthetic:
        for path in sorted(data_dir.glob(SYNTHETIC_GLOB)):
            rows.extend(load_jsonl(path))

    seen_text: dict[str, dict] = {}
    conflicts = []
    dropped_bad_label = 0
    for row in rows:
        text = (row.get('text') or '').strip()
        label = row.get('label')
        if not text or label not in LABEL_TO_ID:
            dropped_bad_label += 1
            continue
        if text in seen_text:
            if seen_text[text]['label'] != label:
                conflicts.append(text)
            continue  # keep the first occurrence either way
        seen_text[text] = row

    if dropped_bad_label:
        print(f'[train] dropped {dropped_bad_label} row(s) with missing text or an unknown label', file=sys.stderr)
    if conflicts:
        print(f'[train] WARNING: {len(conflicts)} duplicate text(s) had conflicting labels — kept the first, dropped the rest:', file=sys.stderr)
        for text in conflicts[:10]:
            print(f'         {text[:70]!r}', file=sys.stderr)

    return list(seen_text.values())


def group_key(row: dict) -> str:
    """Groups rows by source SITE so a train/val split never puts near-duplicate segments from the
    same page on both sides (the concern raised reviewing contributed.jsonl: 10-20 rows per host
    are close paraphrases of the same page's copy, so a random row-level split would overstate
    validation accuracy). Falls back to the row's own text (a singleton group) when no URL is
    recoverable from `notes`, e.g. every seed.jsonl-style hand-written row."""
    notes = row.get('notes') or ''
    prefix = 'from '
    if notes.startswith(prefix):
        url = notes[len(prefix):].split(';', 1)[0].strip()
        try:
            host = urlparse(url).hostname
            if host:
                return host
        except ValueError:
            pass
    return f'text:{row["text"]}'


# A single site group is barred from val if it alone would exceed this fraction of the overall val
# target — found needed the hard way (R79/R80): babacasino.com, captured all at once (121 rows,
# nobody had capped it per-host the way the R74 labeling batch did), landed entirely in val and was
# 23% of it by itself, with zero babacasino.com rows in train. Val metrics became dominated by how
# well the model generalized to one never-seen, FAQ-heavy site rather than being a broad sample —
# a likely cause of the epoch-to-epoch metric oscillation reported by the user. This cap stops any
# one group from doing that again; an oversized group goes to train instead, unconditionally.
MAX_GROUP_VAL_SHARE = 0.10


def split_stratum(row: dict) -> str:
    """The unit stratified_group_split() balances: the label, refined by sub_tag for tagged
    non_gambling rows (P146). Balancing on the label alone let gambling_news/anti_gambling land
    wherever their few large source sites fell: for run13, 54 of 65 tagged rows (83%) went to val,
    so the model trained on 11 examples of the text most of its false positives came from."""
    sub_tags = row.get('sub_tags') or []
    return f"{row['label']}/{sub_tags[0]}" if sub_tags else row['label']


def stratified_group_split(rows: list[dict], val_fraction: float, seed: int) -> tuple[list[dict], list[dict]]:
    """Assigns whole SITE GROUPS (see group_key) to train or val, greedily balancing per-STRATUM
    counts (split_stratum: the label, or label/sub_tag for tagged rows, P146). Not an exact
    stratified split — exact group-stratification is a bin-packing problem — but a greedy heuristic:
    groups are shuffled, sorted largest-first, and each whole group goes to val if it fills more of
    the strata's remaining val gaps than it overshoots (both relative to each stratum's target).
    Revisit if per-stratum val counts end up too small to trust.
    Groups larger than MAX_GROUP_VAL_SHARE of the overall val target always go to train (R80) —
    otherwise a single oversized group can dominate val and make its metrics unrepresentative."""
    groups: dict[str, list[dict]] = defaultdict(list)
    for row in rows:
        groups[group_key(row)].append(row)

    total_by_label = Counter(split_stratum(row) for row in rows)
    target_val_by_label = {label: count * val_fraction for label, count in total_by_label.items()}
    val_count_by_label = Counter()
    max_group_size = MAX_GROUP_VAL_SHARE * sum(target_val_by_label.values())

    group_items = list(groups.items())
    random.Random(seed).shuffle(group_items)
    # Larger groups first: placing them early gives the greedy balancer more room to correct with
    # the many small groups that follow, instead of being stuck with one big group's imbalance late.
    group_items.sort(key=lambda kv: -len(kv[1]))

    train_rows, val_rows = [], []
    oversized_groups = []
    for _group_key, group_rows in group_items:
        if len(group_rows) > max_group_size:
            train_rows.extend(group_rows)
            oversized_groups.append((_group_key, len(group_rows)))
            continue
        group_labels = Counter(split_stratum(r) for r in group_rows)
        # How much of each stratum's remaining val gap THIS group would fill, and how far it would
        # overshoot. The fill is capped at the group's own rows (P146): summing each stratum's whole
        # remaining target instead made any group with one row of an under-filled stratum look like
        # a perfect fit, so large sites landed in val (run13: 83% of tagged rows; social_casino 103
        # val vs 79 train on the R90 data).
        # Both are measured relative to each stratum's target (P146), so overshooting a small stratum
        # (anti_gambling: target ~6) by 9 rows outweighs filling 3 rows of a large one (non_gambling:
        # target ~200). In absolute rows, responsiblegambling.org's 15 anti_gambling rows still went
        # to val whole.
        scale = lambda label: max(1.0, target_val_by_label.get(label, 0))
        deficit = sum(
            min(n, max(0.0, target_val_by_label.get(label, 0) - val_count_by_label[label])) / scale(label)
            for label, n in group_labels.items()
        )
        overshoot = sum(
            max(0.0, val_count_by_label[label] + n - target_val_by_label.get(label, 0)) / scale(label)
            for label, n in group_labels.items()
        )
        send_to_val = deficit >= overshoot and any(
            val_count_by_label[label] < target_val_by_label.get(label, 0) for label in group_labels
        )
        if send_to_val:
            val_rows.extend(group_rows)
            val_count_by_label.update(group_labels)
        else:
            train_rows.extend(group_rows)

    if oversized_groups:
        names = ', '.join(f'{k} ({n})' for k, n in oversized_groups)
        print(f'[train] {len(oversized_groups)} group(s) exceeded MAX_GROUP_VAL_SHARE '
              f'({MAX_GROUP_VAL_SHARE:.0%} of val target = {max_group_size:.0f} rows) and were '
              f'forced to train instead of being eligible for val: {names}')

    return train_rows, val_rows


def compute_class_weights(rows: list[dict]) -> list[float]:
    """Balanced class weights (n_samples / (n_classes * n_samples_in_class)), the same formula
    sklearn.utils.class_weight.compute_class_weight('balanced', ...) uses — implemented by hand so
    --dry-run doesn't need sklearn installed. Order matches LABELS."""
    counts = Counter(row['label'] for row in rows)
    n_samples = len(rows)
    n_classes = len(LABELS)
    return [n_samples / (n_classes * counts.get(label, 1)) for label in LABELS]


def summarize(name: str, rows: list[dict]) -> None:
    counts = Counter(row['label'] for row in rows)
    parts = ', '.join(f'{label}={counts.get(label, 0)}' for label in LABELS)
    print(f'[train] {name}: {len(rows)} row(s) — {parts}')


def check_acceptance_anchors_present(seed_rows: list[dict]) -> bool:
    """--dry-run version of run_acceptance_test(): confirms both TT anchor rows exist in
    seed.jsonl and carry the expected label, without needing a trained model."""
    ok = True
    for anchor in ACCEPTANCE_ANCHORS:
        match = next((r for r in seed_rows if anchor['notes_contains'] in (r.get('notes') or '')), None)
        if not match:
            print(f'[train] ACCEPTANCE TEST: anchor row not found — {anchor["description"]}', file=sys.stderr)
            ok = False
        elif match['label'] != anchor['expect_label']:
            print(
                f'[train] ACCEPTANCE TEST: anchor row has label {match["label"]!r}, expected {anchor["expect_label"]!r} — {anchor["description"]}',
                file=sys.stderr,
            )
            ok = False
    return ok


def run_dry_run(args: argparse.Namespace) -> int:
    """Validates the data pipeline (loading, dedup, split, class weights, acceptance anchors)
    without importing torch/transformers/datasets, so it runs anywhere Python 3 does."""
    print('[train] --dry-run: data checks only, no model will be loaded or trained.\n')

    rows = load_training_rows(args.data_dir, include_synthetic=not args.exclude_synthetic)
    if not rows:
        print(f'[train] no usable rows in {args.data_dir} — label some data first (training/label_cli.js).', file=sys.stderr)
        return 1
    summarize('all training rows (contributed.jsonl + public_corpus_*.jsonl + hard_negative_*.jsonl' + ('' if args.exclude_synthetic else ' + synthetic_*.jsonl') + ')', rows)

    train_rows, val_rows = stratified_group_split(rows, args.val_fraction, args.seed)
    summarize('train split', train_rows)
    summarize('val split', val_rows)
    train_groups = {group_key(r) for r in train_rows}
    val_groups = {group_key(r) for r in val_rows}
    leaked = train_groups & val_groups
    print(f'[train] site groups: {len(train_groups)} train, {len(val_groups)} val, {len(leaked)} overlapping (should be 0)')

    weights = compute_class_weights(train_rows)
    print('[train] class weights (train split): ' + ', '.join(f'{label}={w:.3f}' for label, w in zip(LABELS, weights)))

    seed_rows = load_jsonl(args.seed_path)
    print(f'\n[train] acceptance-test set (seed.jsonl, held out from training): {len(seed_rows)} row(s)')
    unreviewed = [r for r in seed_rows if not r.get('reviewed')]
    if unreviewed:
        print(f'[train] {len(unreviewed)} of {len(seed_rows)} seed row(s) are reviewed:false — a human should spot-check these before trusting acceptance-test results.')
    anchors_ok = check_acceptance_anchors_present(seed_rows)
    print(f'[train] acceptance-test anchor rows present with the expected label: {anchors_ok}')

    print('\n[train] --dry-run OK. Install requirements-train.txt and drop --dry-run to actually train.')
    return 0 if anchors_ok else 1


def run_eval_only(args: argparse.Namespace) -> int:
    """Loads an already-trained checkpoint (--output-dir) and runs the acceptance test against
    seed.jsonl, with no training step. For re-checking a saved checkpoint (e.g. checkpoints/run2)
    against an updated seed.jsonl without paying for another training run."""
    try:
        from transformers import AutoModelForSequenceClassification, AutoTokenizer
    except ImportError as err:
        print(
            f'[train] missing dependency ({err}). Install training/requirements-train.txt. '
            'Use --dry-run instead if you only need the data-pipeline checks.',
            file=sys.stderr,
        )
        return 1

    if not args.output_dir.exists():
        print(f'[train] --eval-only: {args.output_dir} does not exist — nothing to load.', file=sys.stderr)
        return 1

    print(f'[train] --eval-only: loading checkpoint from {args.output_dir} (no training step).')
    tokenizer = AutoTokenizer.from_pretrained(str(args.output_dir))
    model = AutoModelForSequenceClassification.from_pretrained(str(args.output_dir))
    passed = run_acceptance_test(model, tokenizer, args.seed_path)
    return 0 if passed else 1


def run_training(args: argparse.Namespace) -> int:
    try:
        import numpy as np
        import torch
        from datasets import Dataset
        from transformers import (
            AutoModelForSequenceClassification,
            AutoTokenizer,
            Trainer,
            TrainingArguments,
        )
    except ImportError as err:
        print(
            f'[train] missing dependency ({err}). Install training/requirements-train.txt, or run on '
            'a machine/notebook that has it (the project targets a Kaggle notebook for the real run — '
            'training/kaggle_train.ipynb, not yet built). Use --dry-run to check the data pipeline '
            'without these.',
            file=sys.stderr,
        )
        return 1

    rows = load_training_rows(args.data_dir, include_synthetic=not args.exclude_synthetic)
    if not rows:
        print(f'[train] no usable rows in {args.data_dir}.', file=sys.stderr)
        return 1
    summarize('all training rows', rows)
    train_rows, val_rows = stratified_group_split(rows, args.val_fraction, args.seed)
    summarize('train split', train_rows)
    summarize('val split', val_rows)

    class_weights = torch.tensor(compute_class_weights(train_rows), dtype=torch.float32)
    print('[train] class weights: ' + ', '.join(f'{l}={w:.3f}' for l, w in zip(LABELS, class_weights.tolist())))

    tokenizer = AutoTokenizer.from_pretrained(args.model_name)

    def to_hf_dataset(split_rows: list[dict]) -> 'Dataset':
        return Dataset.from_dict({
            'text': [r['text'] for r in split_rows],
            'label': [LABEL_TO_ID[r['label']] for r in split_rows],
        }).map(
            lambda batch: tokenizer(batch['text'], truncation=True, max_length=args.max_length),
            batched=True,
        )

    train_ds = to_hf_dataset(train_rows)
    val_ds = to_hf_dataset(val_rows)

    model = AutoModelForSequenceClassification.from_pretrained(
        args.model_name,
        num_labels=len(LABELS),
        id2label=dict(enumerate(LABELS)),
        label2id=LABEL_TO_ID,
    )

    class WeightedTrainer(Trainer):
        # Only override vs. Trainer's default: apply compute_class_weights() instead of an
        # unweighted CrossEntropyLoss, so the majority class (gambling_operator, currently the
        # largest) doesn't dominate the gradient. See compute_class_weights()'s docstring.
        # label_smoothing (R83): this override bypasses Trainer's own LabelSmoother wrapper, so
        # --label-smoothing has to be threaded through by hand here or it would silently no-op.
        def compute_loss(self, model, inputs, return_outputs=False, **kwargs):
            labels = inputs.pop('labels')
            outputs = model(**inputs)
            loss = torch.nn.functional.cross_entropy(
                outputs.logits, labels, weight=class_weights.to(outputs.logits.device),
                label_smoothing=args.label_smoothing,
            )
            return (loss, outputs) if return_outputs else loss

    def compute_metrics(eval_pred):
        try:
            from sklearn.metrics import precision_recall_fscore_support
        except ImportError:
            precision_recall_fscore_support = None
        logits, labels = eval_pred
        preds = np.argmax(logits, axis=-1)
        accuracy = float((preds == labels).mean())
        metrics = {'accuracy': accuracy}
        if precision_recall_fscore_support:
            precision, recall, f1, _ = precision_recall_fscore_support(
                labels, preds, labels=list(range(len(LABELS))), zero_division=0
            )
            for i, label in enumerate(LABELS):
                metrics[f'f1_{label}'] = float(f1[i])
                metrics[f'precision_{label}'] = float(precision[i])
                metrics[f'recall_{label}'] = float(recall[i])
            metrics['f1_macro'] = float(f1.mean())
        return metrics

    # transformers 5.17.0's TrainingArguments has no warmup_ratio (only the older/lower-level
    # warmup_steps, an absolute count) -- found the hard way when --warmup-ratio raised
    # TypeError (R80). Convert the ratio to steps ourselves so the CLI flag can stay ratio-based
    # (easier to reason about across different epoch counts/dataset sizes than a raw step count).
    steps_per_epoch = math.ceil(len(train_rows) / args.batch_size)
    total_steps = steps_per_epoch * math.ceil(args.epochs)
    warmup_steps = round(args.warmup_ratio * total_steps)
    print(f'[train] warmup: {warmup_steps} step(s) of {total_steps} total ({args.warmup_ratio:.0%})')

    training_args = TrainingArguments(
        output_dir=str(args.output_dir),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        per_device_eval_batch_size=args.batch_size,
        learning_rate=args.lr,
        warmup_steps=warmup_steps,
        weight_decay=args.weight_decay,
        lr_scheduler_type=args.lr_scheduler_type,
        eval_strategy='epoch',
        save_strategy='epoch',
        # Without this, Trainer keeps a full checkpoint (model + optimizer + scheduler state, ~4-5x
        # the model's own size) per epoch forever — 3.3GB for a 4-epoch run of a 66M-param model,
        # found running this for real. 1 keeps only the checkpoint load_best_model_at_end wants.
        save_total_limit=1,
        load_best_model_at_end=True,
        metric_for_best_model='f1_macro',
        logging_steps=10,
        seed=args.seed,
        report_to=[],
        push_to_hub=args.push_to_hub,
        hub_model_id=args.hub_model_id if args.push_to_hub else None,
    )

    trainer = WeightedTrainer(
        model=model,
        args=training_args,
        train_dataset=train_ds,
        eval_dataset=val_ds,
        processing_class=tokenizer,
        compute_metrics=compute_metrics,
    )

    trainer.train(resume_from_checkpoint=args.resume_from_checkpoint)
    val_metrics = trainer.evaluate()
    print('[train] validation metrics:', val_metrics)

    trainer.save_model(str(args.output_dir))
    tokenizer.save_pretrained(str(args.output_dir))

    run_acceptance_test(trainer.model, tokenizer, args.seed_path)

    print(f'\n[train] done. Model saved to {args.output_dir}.')
    print(f'[train] next step: export_onnx.py --checkpoint {args.output_dir} — see docs/classifier_training_pipeline.txt section 8.')
    return 0


def run_acceptance_test(model, tokenizer, seed_path: Path) -> bool:
    """Runs every seed.jsonl row through the trained model and reports EVERY row's pass/fail (not
    just an aggregate count), with the two TT anchor rows (see ACCEPTANCE_ANCHORS) called out
    explicitly. Never trained on — this is the same held-out set --dry-run checks for presence
    only. Per-row output is intentional (user request, 2026-09-23): a pass/fail count alone hides
    which specific rows are wrong, which is what actually matters for deciding whether a checkpoint
    is safe to ship."""
    import torch

    rows = load_jsonl(seed_path)
    if not rows:
        print('[train] ACCEPTANCE TEST: seed.jsonl is empty, nothing to check.', file=sys.stderr)
        return False

    model.eval()
    device = next(model.parameters()).device
    correct = 0
    anchor_results = {}
    row_results = []
    with torch.no_grad():
        for row in rows:
            inputs = tokenizer(row['text'], truncation=True, max_length=DEFAULT_MAX_LENGTH, return_tensors='pt')
            inputs = {k: v.to(device) for k, v in inputs.items()}
            logits = model(**inputs).logits[0]
            probs = torch.softmax(logits, dim=-1)
            top_id = int(torch.argmax(probs))
            top_label = LABELS[top_id]
            passed = top_label == row['label']
            correct += int(passed)
            row_results.append((row, passed, top_label, float(probs[top_id])))
            for anchor in ACCEPTANCE_ANCHORS:
                if anchor['notes_contains'] in (row.get('notes') or ''):
                    anchor_results[anchor['description']] = (passed, top_label, float(probs[top_id]))

    print(f'\n[train] ACCEPTANCE TEST: {correct}/{len(rows)} seed.jsonl row(s) matched their label.')
    print('[train] per-row detail:')
    for row, passed, top_label, confidence in row_results:
        status = 'PASS' if passed else 'FAIL'
        snippet = row['text'][:60] + ('...' if len(row['text']) > 60 else '')
        print(f"[train]   [{status}] expected={row['label']:<17} predicted={top_label:<17} "
              f'({confidence:.3f}) "{snippet}"')

    # Per-label breakdown (user request, 2026-09-25): the aggregate count alone hides whether
    # failures are spread evenly or concentrated in one class.
    correct_by_label = Counter()
    total_by_label = Counter()
    for row, passed, _top_label, _confidence in row_results:
        total_by_label[row['label']] += 1
        correct_by_label[row['label']] += int(passed)
    print('[train] per-label:')
    for label in LABELS:
        n_correct = correct_by_label[label]
        n_total = total_by_label[label]
        rate = f'{100 * n_correct / n_total:.0f}%' if n_total else 'n/a'
        print(f'[train]   {label:<17} {n_correct}/{n_total} ({rate})')

    print()
    for description, (passed, top_label, confidence) in anchor_results.items():
        status = 'PASS' if passed else 'FAIL'
        print(f'[train] ACCEPTANCE TEST [{status}] {description} — predicted {top_label} ({confidence:.3f})')
    if len(anchor_results) < len(ACCEPTANCE_ANCHORS):
        print('[train] ACCEPTANCE TEST: WARNING — not all anchor rows were found in seed.jsonl.', file=sys.stderr)

    return correct == len(rows)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--data-dir', type=Path, default=DATA_DIR, help='directory holding contributed.jsonl (default: training/data)')
    p.add_argument('--seed-path', type=Path, default=SEED_PATH, help='held-out acceptance-test file (default: training/data/seed.jsonl)')
    p.add_argument('--output-dir', type=Path, default=Path(__file__).parent / 'checkpoints' / 'run', help='where to save the fine-tuned model (gitignored: training/checkpoints/)')
    p.add_argument('--model-name', default=DEFAULT_MODEL_NAME, help=f'base model (default: {DEFAULT_MODEL_NAME})')
    p.add_argument('--max-length', type=int, default=DEFAULT_MAX_LENGTH, help='tokenizer max_length (default: %(default)s)')
    p.add_argument('--val-fraction', type=float, default=DEFAULT_VAL_FRACTION, help='fraction of SITE GROUPS held out for validation (default: %(default)s)')
    p.add_argument('--epochs', type=float, default=4.0)
    p.add_argument('--batch-size', type=int, default=16)
    p.add_argument('--lr', type=float, default=2e-5)
    # Both added R80: neither was set before (defaulted to HF's 0/0), which combined with
    # social_casino's heavy class weight (~5x) and <1 example/batch on average gave large, noisy
    # early-training gradient swings -- a plausible contributor to the epoch-to-epoch metric
    # oscillation the user reported. Standard, not exotic, values.
    p.add_argument('--warmup-ratio', type=float, default=0.1, help='fraction of steps spent ramping LR up from 0 before the normal decay schedule (default: %(default)s)')
    p.add_argument('--weight-decay', type=float, default=0.01, help='L2 regularization strength (default: %(default)s)')
    # Both added R83 (cheap headroom checks past run9_lowlr, no new data): label smoothing targets
    # the overconfident-wrong-predictions pattern seen throughout (eval_loss climbing while
    # accuracy plateaus/declines -- classic miscalibration signature); cosine is a smoother decay
    # than the current linear default, sometimes converges better on small datasets.
    p.add_argument('--label-smoothing', type=float, default=0.0, help='label smoothing factor, 0 disables (default: %(default)s)')
    p.add_argument('--lr-scheduler-type', default='linear', help='HF lr_scheduler_type, e.g. linear/cosine (default: %(default)s)')
    p.add_argument('--seed', type=int, default=DEFAULT_SEED)
    p.add_argument('--exclude-synthetic', action='store_true', help='skip synthetic_*.jsonl (run13_smooth was trained without them)')
    p.add_argument('--resume-from-checkpoint', default=None)
    p.add_argument('--push-to-hub', action='store_true', help='upload the result to a public HF Hub repo (new_feature_plan.txt: weights are fetched by classifier-worker.js like the current model)')
    p.add_argument('--hub-model-id', default=None)
    p.add_argument('--dry-run', action='store_true', help='validate the data pipeline only; no torch/transformers/datasets import needed')
    p.add_argument('--eval-only', action='store_true', help='load --output-dir as an already-trained checkpoint and run the seed.jsonl acceptance test only, no training')
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.dry_run:
        return run_dry_run(args)
    if args.eval_only:
        return run_eval_only(args)
    return run_training(args)


if __name__ == '__main__':
    raise SystemExit(main())
