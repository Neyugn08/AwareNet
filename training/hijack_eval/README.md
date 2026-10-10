# Redirect-hijack matcher evaluation (P150)

`extension/gambling-host.js` decides whether a URL's **hostname** looks like a gambling site.
`background.js` uses it to revert or close gambling redirect hijacks. This folder measures that
matcher against the pre-P150 regex.

| File | What |
|---|---|
| `evaluate.js` | Recall on operator / social-casino hosts from `training/data` and `urls_operators_top100.txt`; false positives on `negatives.txt`; precision on Tranco top-10k matches |
| `build_known_domains.py` | Regenerates `KNOWN_GAMBLING_DOMAINS` in `gambling-host.js` from `training/data` operator rows (first URL in `notes`) and `urls_operators_top100.txt`. Re-run after adding operator data |
| `negatives.txt` | Hand-picked URLs that must never match (anti-gambling sites, ordinary sites from the data, P150's words and paths) |
| `tranco_top10k_labels.tsv` | Hand labels (gambling / not / unsure) for every Tranco top-10k host either matcher hits |

Run:

```
curl -sSLO https://tranco-list.eu/top-1m.csv.zip && unzip top-1m.csv.zip   # not committed
node training/hijack_eval/evaluate.js top-1m.csv        # VERBOSE=1 lists the misses
```

The evaluator prints a line for UNLABELLED top-10k matches if the matcher changes or the Tranco list
is newer. Label those in `tranco_top10k_labels.tsv` before comparing numbers.

Caveats:
- The known list is built from the same operator sets the evaluator scores, so "rules + known list"
  is ~100% there by construction. Use "rules only" for how well it generalizes to new domains.
- The rules (keywords, exceptions, weak shapes) were tuned by looking at these same lists and at the
  Tranco top 100k, so the numbers are optimistic.
- The top-10k recall is relative to the gambling sites either matcher found. Gambling sites that
  neither finds are not counted.
