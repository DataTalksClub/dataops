"""Long-running slop-scorer HTTP service for DataOps Promotion Review.

Scores English draft copy with voi-slop-detect-380M (ONNX q8, CPU) plus the
slop-tells regex check — the same metric as the Hetzner `slop-detect` CLI
(see scoring.py). The DataOps Lambda calls POST /score over HTTPS with a
Bearer token; GET /healthz is unauthenticated for the Coolify health check.

Contract:
  GET  /healthz -> 200 {"ok": true, "model": ..., "revision": ..., "loaded": bool}
  POST /score   Authorization: Bearer <SLOP_SCORER_TOKEN>
                {"text": "...", "threshold": 0.18?} ->
                200 {"score","mean_score","band","threshold","hard_tells",
                     "soft_tells","pass","chunks","model","revision"}
                400 empty text / bad JSON / bad threshold; 401 bad token;
                413 text over MAX_TEXT_CHARS.
"""

import hashlib
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import scoring

MODEL_ID = "VoightKampffLabs/voi-slop-detect-380M"
MODEL_DIR = Path(os.environ.get("SLOP_SCORER_MODEL_DIR", Path(__file__).resolve().parent / "model"))
PORT = int(os.environ.get("SLOP_SCORER_PORT", "8080"))
MAX_TEXT_CHARS = 200_000

_token = os.environ.get("SLOP_SCORER_TOKEN", "")
if not _token:
    raise SystemExit("SLOP_SCORER_TOKEN is required")
TOKEN_DIGEST = hashlib.sha256(_token.encode()).digest()


def load_model():
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    tok = Tokenizer.from_file(str(MODEL_DIR / "tokenizer.json"))
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    sess = ort.InferenceSession(str(MODEL_DIR / "model_quantized.onnx"), opts, providers=["CPUExecutionProvider"])
    bands = json.loads((MODEL_DIR / "bands.json").read_text())
    bos = tok.token_to_id("<|endoftext|>")
    if not isinstance(bos, int):
        raise SystemExit("tokenizer is missing the <|endoftext|> token")
    fence = scoring.FENCE_RE

    def score_chunk(chunk):
        arr = np.array([chunk], dtype=np.int64)
        logits = sess.run(["logits"], {"input_ids": arr, "attention_mask": np.ones_like(arr)})[0]
        return float(1.0 / (1.0 + np.exp(-logits.reshape(-1)[0])))

    def score_text(text, threshold):
        cleaned = fence.sub("```\n```", text)
        ids = tok.encode(cleaned, add_special_tokens=False).ids
        result = scoring.evaluate_token_ids(score_chunk, ids, bos, text, threshold, bands)
        result.update({"model": MODEL_ID, "revision": REVISION})
        return result

    return score_text, bands


SCORE_TEXT, BANDS = None, {}
REVISION = (MODEL_DIR / "REVISION").read_text().strip() if (MODEL_DIR / "REVISION").exists() else "unknown"


def ensure_model():
    """Load the ONNX weights once. Import-safe: unit tests inject SCORE_TEXT."""
    global SCORE_TEXT, BANDS
    if SCORE_TEXT is None:
        SCORE_TEXT, BANDS = load_model()
    return SCORE_TEXT


def check_auth(headers):
    presented = (headers.get("Authorization") or "")
    if not presented.startswith("Bearer "):
        return False
    candidate = hashlib.sha256(presented[len("Bearer "):].encode()).digest()
    return hmac.compare_digest(candidate, TOKEN_DIGEST)


class Handler(BaseHTTPRequestHandler):
    server_version = "slop-scorer/1"

    def log_message(self, *args):  # quiet; Coolify collects stdout on errors
        pass

    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?", 1)[0] != "/healthz":
            return self.send_json(404, {"error": "not found"})
        self.send_json(200, {"ok": True, "model": MODEL_ID, "revision": REVISION, "loaded": True})

    def do_POST(self):
        if self.path.split("?", 1)[0] != "/score":
            return self.send_json(404, {"error": "not found"})
        if not check_auth(self.headers):
            return self.send_json(401, {"error": "unauthorized"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self.send_json(400, {"error": "bad content length"})
        if length <= 0 or length > MAX_TEXT_CHARS:
            return self.send_json(413 if length > MAX_TEXT_CHARS else 400, {"error": "text is empty" if length <= 0 else "text too long"})
        try:
            payload = json.loads(self.rfile.read(length))
        except (ValueError, OSError):
            return self.send_json(400, {"error": "invalid JSON"})
        text = payload.get("text") if isinstance(payload, dict) else None
        if not isinstance(text, str) or not text.strip():
            return self.send_json(400, {"error": "text is empty"})
        if len(text) > MAX_TEXT_CHARS:
            return self.send_json(413, {"error": "text too long"})
        threshold = scoring.DEFAULT_THRESHOLD
        if isinstance(payload, dict) and payload.get("threshold") is not None:
            try:
                threshold = float(payload["threshold"])
            except (TypeError, ValueError):
                return self.send_json(400, {"error": "threshold must be a number in (0, 1]"})
            if not 0 < threshold <= 1:
                return self.send_json(400, {"error": "threshold must be a number in (0, 1]"})
        try:
            scorer = SCORE_TEXT or ensure_model()
            result = scorer(text, threshold)
        except Exception as error:  # never crash the worker on one bad input
            return self.send_json(500, {"error": f"scoring failed: {error}"})
        self.send_json(200, result)


if __name__ == "__main__":
    ensure_model()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"slop-scorer listening on :{PORT} model={MODEL_ID} revision={REVISION}", flush=True)
    server.serve_forever()
