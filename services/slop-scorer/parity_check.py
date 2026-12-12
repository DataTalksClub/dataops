"""Compare this service's scoring core against the canonical slop-detect CLI.

Usage (Hetzner, model installed):
  SLOP_DETECT_MODEL_DIR=~/.local/share/slop-detect/model \
  PYTHONPATH=bots-management/tools/slop-detect:services/slop-scorer \
  ~/.local/share/slop-detect/venv/bin/python services/slop-scorer/parity_check.py a.txt b.txt
"""

import sys

import scoring
import slop_detect as canon

THRESHOLD = 0.18


def main(files):
    model = canon.load_model()
    _, tok, sess, bands = model
    import numpy as np

    bos = tok.token_to_id("<|endoftext|>")

    def score_fn(chunk):
        arr = np.array([chunk], dtype=np.int64)
        logits = sess.run(["logits"], {"input_ids": arr, "attention_mask": np.ones_like(arr)})[0]
        return float(1.0 / (1.0 + np.exp(-logits.reshape(-1)[0])))

    failed = False
    for path in files:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
        cleaned = scoring.FENCE_RE.sub("```\n```", text)
        ids = tok.encode(cleaned, add_special_tokens=False).ids
        mine = scoring.evaluate_token_ids(score_fn, ids, bos, text, THRESHOLD, bands)
        theirs = canon.evaluate(model, path, text, THRESHOLD, True)
        theirs.pop("name")
        theirs.pop("reasons")
        match = mine == theirs
        failed = failed or not match
        print(("MATCH " if match else "DIFF ") + path)
        if not match:
            print("  service:", mine)
            print("  cli:    ", theirs)
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main(sys.argv[1:])
