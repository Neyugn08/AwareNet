#!/usr/bin/env python3
"""Publishes an export_onnx.py output dir to the Hugging Face Hub, where classifier-worker.js's
CLASSIFIER_MODEL_ID loads it at runtime. Defaults: checkpoints/run13_smooth_onnx ->
Neyugn08/awarenet-gambling-classifier-first-version (the production model). Publish a new model to
a NEW repo id and then change CLASSIFIER_MODEL_ID: rollback stays a one-line change, and the
browser's cached copy of the old model cannot be served for the new one. See
docs/classifier_training_pipeline.txt sections 6-8.

Requires you to be logged in with YOUR HF account first (this script does not carry credentials):
  training/.venv/bin/hf auth login
or set the HF_TOKEN env var to a write-scoped token.

Usage:
  training/.venv/bin/python training/publish_to_hub.py
  training/.venv/bin/python training/publish_to_hub.py --local-dir training/checkpoints/run17_r90_onnx --repo-id <you>/<new-repo>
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
        commit_message=f'Publish {args.local_dir.name} (ONNX, int8 quantized) — 3-way gambling_operator/non_gambling/social_casino classifier'
    )
    print(f'[publish] done. Model is live at https://huggingface.co/{args.repo_id}')
    print(f"[publish] next: set CLASSIFIER_MODEL_ID in extension/classifier-worker.js to '{args.repo_id}' (if it isn't already).")
    return 0


if __name__ == '__main__':
    sys.exit(main())
