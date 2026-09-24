#!/usr/bin/env python3
"""Build training/data/public_corpus_agnews.jsonl — a non_gambling volume
bootstrap from the AG News dataset (root cause: non_gambling class was
under-represented and low-diversity relative to gambling_operator; see
docs/new_feature_plan.txt Initiative 1, Data section, item (b)).

Run: training/.venv/bin/python training/build_public_corpus.py

Picks SAMPLE_SIZE rows evenly across AG News's 4 categories (World, Sports,
Business, Sci/Tech), cleans the dataset's literal "\\n" escape artifacts,
and drops any row that matches a conservative gambling-keyword filter (belt
and suspenders — AG News is not expected to contain real gambling content,
but "bet"/"odds" show up as business/sports metaphors, e.g. "placed its bets
on the market", so those are filtered out too rather than risk a mislabeled
non_gambling row). The filter itself lives in gambling_keyword_filter.py,
shared with build_hard_negative_promotional.py (R76).

Output schema matches training/data/contributed.jsonl (see train.py
load_training_rows). labeled_by is set to "human" because AG News's
World/Sports/Business/Sci-Tech categories were human-assigned by the
dataset's original curators; our own step (mapping "not gambling news" ->
non_gambling) is a deterministic, near-zero-risk filter, not an LLM judgment
call like the contributed.jsonl LLM-labeled rows.
"""
import json
import random
import sys
from pathlib import Path

from datasets import load_dataset

from gambling_keyword_filter import clean_whitespace, is_gambling_flavored

DATA_DIR = Path(__file__).parent / "data"
OUT_PATH = DATA_DIR / "public_corpus_agnews.jsonl"
SAMPLE_SIZE = 400
SEED = 20260922

CATEGORY_NAMES = ["World", "Sports", "Business", "Sci/Tech"]


def clean_text(text):
    # AG News ships literal backslash-n sequences (not real newlines) from
    # its original scraping/export step. Collapse them to a single space.
    return clean_whitespace(text)


def main():
    print("[public_corpus] loading fancyzhx/ag_news (train split)...")
    ds = load_dataset("fancyzhx/ag_news", split="train")

    by_category = {i: [] for i in range(4)}
    for row in ds:
        text = clean_text(row["text"])
        if is_gambling_flavored(text):
            continue
        by_category[row["label"]].append(text)

    rng = random.Random(SEED)
    per_category = SAMPLE_SIZE // 4
    picked = []
    for cat_id, texts in by_category.items():
        rng.shuffle(texts)
        chosen = texts[:per_category]
        print(f"[public_corpus] {CATEGORY_NAMES[cat_id]}: {len(texts)} candidates after filter, picked {len(chosen)}")
        for text in chosen:
            picked.append((text, CATEGORY_NAMES[cat_id]))

    rng.shuffle(picked)

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        for text, category in picked:
            row = {
                "text": text,
                "label": "non_gambling",
                "sub_tags": [],
                "lang": "en",
                "source": "public_corpus",
                "labeled_by": "human",
                "reviewed": False,
                "date_added": "2026-09-22",
                "notes": f"AG News (fancyzhx/ag_news), category={category}",
            }
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    print(f"[public_corpus] wrote {len(picked)} rows to {OUT_PATH}")


if __name__ == "__main__":
    sys.exit(main())
