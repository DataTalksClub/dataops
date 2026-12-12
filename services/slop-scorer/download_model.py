"""Fetch the pinned voi-slop-detect-380M weights at Docker build time.

Same pin and file set as bots-management tools/slop-detect/install.sh so the
service scores exactly what the `slop-detect` CLI scores.
"""

import os
import shutil
import sys
from pathlib import Path

REPO_ID = "VoightKampffLabs/voi-slop-detect-380M"
PINNED_REVISION = os.environ.get("SLOP_DETECT_REVISION", "a109d591b8b62541f362d873765900380b2bd0ea")
FILES = [
    "onnx/model_quantized.onnx",
    "onnx/model_quantized.onnx_data",
    "tokenizer.json",
    "tokenizer_config.json",
    "bands.json",
    "config.json",
]

dest = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent / "model")
dest.mkdir(parents=True, exist_ok=True)

from huggingface_hub import hf_hub_download  # noqa: E402

for rel in FILES:
    cached = hf_hub_download(REPO_ID, rel, revision=PINNED_REVISION)
    out = dest / Path(rel).name
    shutil.copyfile(os.path.realpath(cached), out)
    os.chmod(out, 0o644)
(dest / "REVISION").write_text(PINNED_REVISION + "\n", encoding="utf-8")
print(f"model {REPO_ID}@{PINNED_REVISION} -> {dest}")
