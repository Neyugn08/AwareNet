#!/usr/bin/env python3
"""Exports a train.py checkpoint to ONNX + int8-quantizes it, producing the same directory layout
Transformers.js expects (config.json, tokenizer files, onnx/model_quantized.onnx) — the same shape
as the current Xenova/bart-large-mnli, so classifier-worker.js's pipeline() call keeps working with
only the model id and output-shaping code changed. See docs/new_feature_plan.txt "Export" and
docs/classifier_training_pipeline.txt section 6.

Usage:
  training/.venv/bin/python training/export_onnx.py --checkpoint checkpoints/run13_smooth --output-dir checkpoints/run13_smooth_onnx

Installing optimum[onnxruntime] downgraded this venv's transformers from 5.17.0 to 4.57.6 and
huggingface_hub similarly (pip's resolver, not a manual choice) — re-verified train.py still works
against the downgrade with a 1-epoch smoke test before this script was written; see
requirements-train.txt and docs/changes.txt.
"""
import argparse
import shutil
import sys
from pathlib import Path


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--checkpoint', type=Path, required=True, help='a train.py output-dir, e.g. checkpoints/run13_smooth')
    p.add_argument('--output-dir', type=Path, required=True, help='where to write the ONNX export')
    args = p.parse_args(argv)

    from optimum.onnxruntime import ORTModelForSequenceClassification, ORTQuantizer
    from optimum.onnxruntime.configuration import AutoQuantizationConfig
    from transformers import AutoTokenizer

    checkpoint = str(args.checkpoint)
    output_dir = args.output_dir
    onnx_dir = output_dir  # optimum saves model.onnx here directly; we move it into onnx/ after

    print(f'[export] loading {checkpoint} and exporting to ONNX...')
    model = ORTModelForSequenceClassification.from_pretrained(checkpoint, export=True)
    tokenizer = AutoTokenizer.from_pretrained(checkpoint)

    output_dir.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(output_dir)
    tokenizer.save_pretrained(output_dir)
    print(f'[export] saved unquantized ONNX + tokenizer + config to {output_dir}')

    print('[export] quantizing to int8 (dynamic, per-tensor — matches typical Transformers.js '
          'q8 conversions)...')
    quantizer = ORTQuantizer.from_pretrained(output_dir)
    qconfig = AutoQuantizationConfig.avx512_vnni(is_static=False, per_channel=False)
    quantizer.quantize(save_dir=output_dir, quantization_config=qconfig)

    # optimum writes model.onnx (fp32) and model_quantized.onnx (int8) at the top level.
    # Transformers.js expects the ONNX file(s) inside an onnx/ subdirectory. Move both there
    # (keeping model.onnx too, in case dtype:'fp32' or 'q8' fallback ever matters) and leave
    # config.json/tokenizer files at the top level, matching Xenova/bart-large-mnli's layout.
    onnx_subdir = output_dir / 'onnx'
    onnx_subdir.mkdir(exist_ok=True)
    moved = []
    for name in ('model.onnx', 'model_quantized.onnx'):
        src = output_dir / name
        if src.exists():
            dst = onnx_subdir / name
            shutil.move(str(src), str(dst))
            moved.append(name)
    if 'model_quantized.onnx' not in moved:
        print('[export] ERROR: model_quantized.onnx was not produced — check the quantization step above.', file=sys.stderr)
        return 1

    fp32_size = (onnx_subdir / 'model.onnx').stat().st_size / 1e6 if (onnx_subdir / 'model.onnx').exists() else 0
    q_size = (onnx_subdir / 'model_quantized.onnx').stat().st_size / 1e6
    print(f'[export] onnx/model.onnx: {fp32_size:.1f}MB, onnx/model_quantized.onnx: {q_size:.1f}MB')
    print(f'[export] done. {output_dir} is ready to publish (see docs/new_feature_plan.txt Export/Integration).')
    return 0


if __name__ == '__main__':
    sys.exit(main())
