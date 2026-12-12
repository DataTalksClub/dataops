"""Scoring core for the DataOps slop-scorer service.

Vendored from bots-management `tools/slop-detect/slop_detect.py` (the Hetzner
`slop-detect` CLI, voi-slop-detect-380M ONNX q8, CPU only). The metric is
identical on purpose: the same chunking, the same band edges, the same
regex tells, the same gate (score >= threshold or any hard tell fails).

Do not invent a new metric here. When the canonical checker changes, copy the
change over and keep the model revision pin in sync (see README.md).
"""

import re

DEFAULT_THRESHOLD = 0.18
CHUNK_TOKENS = 510
MAX_CHUNKS = 40

FENCE_RE = re.compile(r"```.*?```", re.S)
HARD_TELLS = {
    "em-dash": re.compile("—"),
    "en-dash": re.compile("–"),
    "negative-parallelism": re.compile(
        r"\b(?:it['’]s|this is|that['’]s|they['’]re|this isn['’]t|it isn['’]t) not (?:just |about |only )[^.!?\n]{3,60}[.;,]\s*(?:it['’]s|this is|that['’]s|they['’]re|but)\b",
        re.I),
}
SOFT_TELLS = {
    "bold-bullet": re.compile(r"(?m)^\s*[-*]\s+\*\*[^*]{2,40}\*\*:"),
    "emoji-bullet": re.compile(r"(?m)^\s*[✅❌\U0001F680\U0001F4A1\U0001F449✨\U0001F525]\s"),
}
VOCAB = [
    "delve", "tapestry", "landscape", "leverage", "robust", "seamless", "unlock", "elevate",
    "empower", "foster", "navigate", "crucial", "pivotal", "game-changer", "deep dive",
    "at the end of the day", "double-edged sword", "treasure trove", "testament to", "vibrant",
    "bustling", "moreover", "furthermore", "in today's", "paradigm", "unleash", "supercharge",
]
VOCAB_RE = re.compile(r"\b(" + "|".join(re.escape(v) for v in VOCAB) + r")", re.I)


def tells(text):
    """Split AI tells into (hard, soft) {label: count} maps. Same as slop_detect.tells."""
    hard = {k: len(r.findall(text)) for k, r in HARD_TELLS.items()}
    soft = {k: len(r.findall(text)) for k, r in SOFT_TELLS.items()}
    soft["vocab"] = len(VOCAB_RE.findall(text))
    return ({k: v for k, v in hard.items() if v}, {k: v for k, v in soft.items() if v})


def band(score, bands):
    """Band from the model's bands.json. Same as slop_detect.band."""
    if score < bands["human_max"]:
        return "human"
    return "ai-generated" if score >= bands["generated_min"] else "ai-edited"


def chunk_ids(ids, bos_token_id):
    """Split token ids into model-sized chunks, capped like the CLI."""
    chunks = [ids[i:i + CHUNK_TOKENS] for i in range(0, max(len(ids), 1), CHUNK_TOKENS)][:MAX_CHUNKS]
    return [[bos_token_id] + chunk for chunk in chunks]


def evaluate_token_ids(score_fn, ids, bos_token_id, text, threshold, bands, use_tells=True):
    """Score pre-tokenized text. Same gate as slop_detect.evaluate.

    score_fn(chunk_ids) -> float logistic score for one chunk.
    Returns the same result shape the CLI produces (minus name/reasons).
    """
    hard, soft = tells(text) if use_tells else ({}, {})
    chunks = chunk_ids(ids, bos_token_id)
    scores = [score_fn(chunk) for chunk in chunks]
    score = max(scores)
    mean = sum(scores) / len(scores)
    passed = not (score >= threshold or hard)
    return {
        "score": round(score, 4),
        "mean_score": round(mean, 4),
        "chunks": len(scores),
        "band": band(score, bands),
        "threshold": threshold,
        "hard_tells": hard,
        "soft_tells": soft,
        "pass": passed,
    }
