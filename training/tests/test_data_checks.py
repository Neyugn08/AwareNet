"""Unit tests for training/data_checks.py (R104): a clean synthetic dataset passes every check, and
each planted problem (the kinds that actually happened in this project) fails the right check.
Also: train.py does not train when a check fails.

Run: python3 -m unittest discover -s training/tests   (no torch needed)
"""
import copy
import io
import random
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import data_checks as dc  # noqa: E402
import train  # noqa: E402

LABELS = train.LABELS
_rng = random.Random(7)
_used = set()


def words(n=10):
    """Random, never-repeated words, so unrelated rows are never near-duplicates."""
    out = []
    while len(out) < n:
        w = ''.join(_rng.choice('abcdefghijklmnopqrstuvwxyz') for _ in range(7))
        if w not in _used:
            _used.add(w)
            out.append(w)
    return ' '.join(out)


def row(label, host=None, text=None, **extra):
    r = {'text': text or words(), 'label': label, 'sub_tags': [], 'reviewed': True,
         'notes': f'from https://{host}/page' if host else 'hand-written'}
    r.update(extra)
    return r


def clean_context():
    train_rows, val_rows = [], []
    for label in LABELS:
        for s in range(6):  # sites 0-2 -> val (3 sites x 5 = 15 rows), 3-5 -> train
            host = f'www.{label[:4]}{s}.com'
            (val_rows if s < 3 else train_rows).extend(row(label, host) for _ in range(5))
    seed = [row(l) for l in LABELS for _ in range(3)]
    seed[0]['notes'] = train.ACCEPTANCE_ANCHORS[0]['notes_contains']
    seed[0]['label'] = train.ACCEPTANCE_ANCHORS[0]['expect_label']
    seed[1]['notes'] = train.ACCEPTANCE_ANCHORS[1]['notes_contains']
    seed[1]['label'] = train.ACCEPTANCE_ANCHORS[1]['expect_label']
    test = [row(l, f'www.test{l[:4]}{s}.com') for l in LABELS for s in range(3) for _ in range(4)]
    regression = [row('non_gambling') for _ in range(3)]
    training = train_rows + val_rows
    return dc.Context(
        training_rows=training, train_rows=train_rows, val_rows=val_rows, seed_rows=seed, test_rows=test,
        regression_rows=regression,
        source_files={'contributed.jsonl': training, 'seed.jsonl': seed, 'test_set.jsonl': test,
                      'regression_realsite_fp.jsonl': regression},
        val_fraction=0.2, split_seed=42,
        offscreen_js="const original = (raw || '').slice(0, 500);",
        evaluate_js='const t = full.slice(0, 500);')


def add_training(ctx, r, to='train'):
    """Adds a row to training data the way train.py would see it (split side + source file)."""
    ctx.training_rows.append(r)
    (ctx.train_rows if to == 'train' else ctx.val_rows).append(r)
    ctx.source_files['contributed.jsonl'] = ctx.training_rows


class CleanData(unittest.TestCase):
    def test_every_check_passes(self):
        ctx = clean_context()
        for check in dc.CHECKS:
            with self.subTest(check=check.__name__):
                self.assertEqual(check(ctx), [])
        self.assertTrue(dc.run_checks(ctx, out=io.StringIO()))


class PlantedProblems(unittest.TestCase):
    def setUp(self):
        self.ctx = clean_context()

    def fails(self, check):
        problems = check(self.ctx)
        self.assertTrue(problems, f'{check.__name__} should have failed')
        return problems

    def test_unknown_label(self):
        add_training(self.ctx, row('gambling'))
        self.fails(dc.check_schema)

    def test_sub_tag_on_gambling_row(self):
        add_training(self.ctx, row('gambling_operator', sub_tags=['gambling_news']))
        self.fails(dc.check_schema)

    def test_same_text_two_labels(self):
        self.ctx.seed_rows.append(row('social_casino', text=self.ctx.train_rows[0]['text']))
        self.fails(dc.check_no_conflicting_labels)

    def test_test_set_missing_a_label(self):
        self.ctx.test_rows = [r for r in self.ctx.test_rows if r['label'] != 'social_casino']
        self.fails(dc.check_eval_sets_present)

    def test_anchor_missing(self):
        self.ctx.seed_rows[1]['notes'] = 'something else'
        self.fails(dc.check_acceptance_anchors)

    def test_anchor_mislabeled(self):
        self.ctx.seed_rows[0]['label'] = 'gambling_operator'
        self.fails(dc.check_acceptance_anchors)

    def test_test_site_via_other_subdomain(self):
        # R103: about.olg.ca was trained on while www.olg.ca was a test site.
        test_host = train.group_key(self.ctx.test_rows[-1])
        add_training(self.ctx, row(self.ctx.test_rows[-1]['label'], 'about.' + test_host.removeprefix('www.')))
        problems = self.fails(dc.check_no_test_site_in_training)
        self.assertIn(train.site_domain(test_host), problems[0])

    def test_url_in_notes_without_site_key(self):
        # R107: notes like "G1. from https://..." must still group by site.
        r = row('gambling_operator', 'www.prefixed.com')
        r['notes'] = 'G1. ' + r['notes']
        self.assertEqual(train.group_key(r), 'www.prefixed.com')
        with mock.patch.object(train, 'group_key', return_value='text:x'):
            add_training(self.ctx, r)
            self.fails(dc.check_site_keys_resolve)

    def test_exact_eval_row_in_training(self):
        # R100: a seed row had leaked into training.
        add_training(self.ctx, copy.deepcopy(self.ctx.seed_rows[5]))
        self.fails(dc.check_no_eval_text_in_training)

    def test_near_duplicate_of_test_row_in_training(self):
        t = self.ctx.test_rows[0]['text'].split()
        add_training(self.ctx, row(self.ctx.test_rows[0]['label'], 'www.other.com', text=' '.join(t[:-1])))
        self.fails(dc.check_no_eval_text_in_training)

    def test_reference_row_in_training(self):
        # D13: reference_ambiguous.jsonl rows are never trained on.
        ref = row('social_casino', 'www.refonly.com')
        self.ctx.reference_rows = [ref]
        add_training(self.ctx, copy.deepcopy(ref))
        self.fails(dc.check_no_eval_text_in_training)

    def test_seed_row_inside_test_set(self):
        self.ctx.test_rows.append(copy.deepcopy(self.ctx.seed_rows[4]))
        self.fails(dc.check_eval_sets_disjoint)

    def test_test_site_over_cap(self):
        self.ctx.test_rows += [row('non_gambling', 'www.bigtest.com') for _ in range(11)]
        self.fails(dc.check_test_set_integrity)

    def test_duplicate_test_text(self):
        self.ctx.test_rows.append(copy.deepcopy(self.ctx.test_rows[0]))
        self.fails(dc.check_test_set_integrity)

    def test_site_in_train_and_val_through_subdomain(self):
        val_host = train.group_key(self.ctx.val_rows[0])
        add_training(self.ctx, row('non_gambling', 'promo.' + val_host.removeprefix('www.')))
        self.fails(dc.check_split_no_site_overlap)

    def test_text_in_train_and_val(self):
        add_training(self.ctx, row(self.ctx.val_rows[0]['label'], text=self.ctx.val_rows[0]['text']))
        self.fails(dc.check_split_no_text_overlap)

    def test_val_with_too_few_sites(self):
        # R100: val social_casino came from 2 sites, one of them 20 of 25 rows.
        self.ctx.val_rows = [r for r in self.ctx.val_rows
                             if not (r['label'] == 'social_casino' and train.group_key(r).endswith('2.com'))]
        self.fails(dc.check_split_covers_labels)

    def test_label_missing_from_train(self):
        self.ctx.train_rows = [r for r in self.ctx.train_rows if r['label'] != 'gambling_operator']
        self.fails(dc.check_split_covers_labels)

    def test_one_site_dominates_val(self):
        for _ in range(12):
            add_training(self.ctx, row('social_casino', 'www.huge.com'), to='val')
        self.fails(dc.check_split_site_cap)

    def test_production_cut_changed(self):
        self.ctx.offscreen_js = "const original = (raw || '').slice(0, 400);"
        self.fails(dc.check_char_cap_matches_production)

    def test_evaluator_cut_removed(self):
        self.ctx.evaluate_js = 'const t = full;'
        self.fails(dc.check_char_cap_matches_production)

    def test_crashing_check_counts_as_failure(self):
        self.ctx.seed_rows = None  # a check that raises must fail, not pass silently
        out = io.StringIO()
        self.assertFalse(dc.run_checks(self.ctx, out=out))
        self.assertIn('check crashed', out.getvalue())

    def test_report_names_failed_checks(self):
        add_training(self.ctx, copy.deepcopy(self.ctx.test_rows[0]))
        out = io.StringIO()
        self.assertFalse(dc.run_checks(self.ctx, out=out))
        report = out.getvalue()
        self.assertIn('FAIL  no_eval_text_in_training', report)
        self.assertIn('training will not start', report)
        self.assertIn('PASS  schema', report)


class TrainingIsBlocked(unittest.TestCase):
    def test_no_training_when_a_check_fails(self):
        with mock.patch.object(dc, 'run_checks', return_value=False), \
             mock.patch.object(dc, 'build_context', return_value=None), \
             mock.patch.object(train, 'run_training') as run_training, \
             mock.patch.object(train, 'run_dry_run') as run_dry_run, \
             mock.patch('sys.stderr', new_callable=io.StringIO) as err:
            self.assertEqual(train.main(['--exclude-synthetic']), 1)
            self.assertEqual(train.main(['--dry-run']), 1)
        run_training.assert_not_called()
        run_dry_run.assert_not_called()
        self.assertIn('Nothing was trained', err.getvalue())

    def test_training_runs_when_checks_pass(self):
        with mock.patch.object(dc, 'run_checks', return_value=True), \
             mock.patch.object(dc, 'build_context', return_value=None), \
             mock.patch.object(train, 'run_training', return_value=0) as run_training, \
             mock.patch('sys.stdout', new_callable=io.StringIO):
            self.assertEqual(train.main([]), 0)
        run_training.assert_called_once()


if __name__ == '__main__':
    unittest.main()
