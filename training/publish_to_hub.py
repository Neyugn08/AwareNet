#!/usr/bin/env python3
"""Publishes checkpoints/run13_smooth_onnx to the Hugging Face Hub as
Neyugn08/awarenet-gambling-classifier-first-version, so classifier-worker.js's CLASSIFIER_MODEL_ID
can load it at runtime like the old Xenova/bart-large-mnli. See docs/classifier_training_pipeline.txt
section 6/7 and docs/new_feature_plan.txt.

Requires you to be logged in with YOUR HF account first (this script does not carry credentials):
  training/.venv/bin/huggingface-cli login
or set the HF_TOKEN env var to a write-scoped token.

Usage:
  training/.venv/bin/python training/publish_to_hub.py
  training/.venv/bin/python training/publish_to_hub.py --repo-id someone-else/some-repo --private
"""
import argparse
import sys
from pathlib import Path

DEFAULT_REPO_ID = 'Neyugn08/awarenet-gambling-classifier-first-version'
DEFAULT_LOCAL_DIR = Path(__file__).parent / 'checkpoints' / 'run13_smooth_onnx'


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--local-dir', type=Path, default=DEFAULT_LOCAL_DIR, help='ONNX export dir from export_onnx.py')
    p.add_argument('--repo-id', default=DEFAULT_REPO_ID, help='HF Hub repo id, e.g. username/repo-name')
    p.add_argument('--private', action='store_true', help='create the repo as private (default: public)')
    args = p.parse_args(argv)

    if not args.local_dir.exists():
        print(f'[publish] ERROR: {args.local_dir} does not exist — run export_onnx.py first.', file=sys.stderr)
        return 1
    quantized = args.local_dir / 'onnx' / 'model_quantized.onnx'
    if not quantized.exists():
        print(f'[publish] ERROR: {quantized} not found — export_onnx.py must have failed or was pointed elsewhere.', file=sys.stderr)
        return 1

    from huggingface_hub import HfApi

    api = HfApi()
    print(f'[publish] creating (or reusing) repo {args.repo_id} (private={args.private})...')
    api.create_repo(repo_id=args.repo_id, repo_type='model', private=args.private, exist_ok=True)

    print(f'[publish] uploading {args.local_dir} -> {args.repo_id} ...')
    api.upload_folder(
        folder_path=str(args.local_dir),
        repo_id=args.repo_id,
        repo_type='model',
        commit_message='Publish run13_smooth (ONNX, int8 quantized) — 3-way gambling_operator/non_gambling/social_casino classifier'
    )
    print(f'[publish] done. Model is live at https://huggingface.co/{args.repo_id}')
    print('[publish] classifier-worker.js CLASSIFIER_MODEL_ID already points at this repo id.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
