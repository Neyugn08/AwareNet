"""Shared gambling-keyword safety filter for bulk/public-dataset training data builders
(build_public_corpus.py, build_hard_negative_promotional.py). Not used by train.py itself and not
a production detection mechanism — GAMBLING_KEYWORDS in content.js is separate and unrelated.

Purpose: when sampling non_gambling volume from a public dataset nobody reviews row-by-row, it's
cheaper to over-filter than to risk a mislabeled non_gambling row slipping through. Deliberately
catches some false positives (ordinary business/sports "bet"-as-metaphor text, e.g. "placed its
bets on the market") for that reason — see build_public_corpus.py's original comment (R74).
"""
import re

GAMBLING_PATTERN = re.compile(
    r"\b("
    r"bet|bets|betting|bettor|bettors|"
    r"gambl\w*|"
    r"casino\w*|"
    r"wager\w*|"
    r"poker|"
    r"jackpot\w*|"
    r"lottery|lotto|"
    r"sportsbook\w*|"
    r"parlay\w*|"
    r"roulette|"
    r"blackjack|"
    r"slot machine\w*|"
    r"slots?\b|"
    r"free spins?|"
    r"odds"
    r")\b",
    re.IGNORECASE,
)


def is_gambling_flavored(text: str) -> bool:
    return bool(GAMBLING_PATTERN.search(text))


def clean_whitespace(text: str) -> str:
    text = text.replace("\\n", " ").replace("\\", " ")
    return re.sub(r"\s+", " ", text).strip()
