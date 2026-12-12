"""Unit tests for the slop-scorer service. No model download: scoring logic is
tested with injected chunk scores; the HTTP contract with a stubbed model."""

import json
import os
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

os.environ.setdefault("SLOP_SCORER_TOKEN", "test-token-123")

import scoring

HERE = Path(__file__).resolve().parent


class TellsTest(unittest.TestCase):
    def test_hard_tells(self):
        hard, soft = scoring.tells("One — two – three")
        self.assertEqual(hard, {"em-dash": 1, "en-dash": 1})
        self.assertEqual(soft, {})

    def test_soft_tells_and_vocab(self):
        hard, soft = scoring.tells("- **Label**: value\nDelve into the paradigm")
        self.assertEqual(hard, {})
        self.assertEqual(soft.get("bold-bullet"), 1)
        self.assertGreaterEqual(soft.get("vocab", 0), 2)

    def test_clean_text_has_no_tells(self):
        self.assertEqual(scoring.tells("Just a plain hello."), ({}, {}))


class ChunkingTest(unittest.TestCase):
    def test_short_text_is_one_chunk_with_bos(self):
        self.assertEqual(scoring.chunk_ids([1, 2, 3], 0), [[0, 1, 2, 3]])

    def test_empty_text_is_one_empty_chunk_with_bos(self):
        self.assertEqual(scoring.chunk_ids([], 0), [[0]])

    def test_long_text_is_capped(self):
        ids = list(range(scoring.CHUNK_TOKENS * scoring.MAX_CHUNKS + 100))
        chunks = scoring.chunk_ids(ids, 7)
        self.assertEqual(len(chunks), scoring.MAX_CHUNKS)
        self.assertTrue(all(len(c) == scoring.CHUNK_TOKENS + 1 for c in chunks))
        self.assertTrue(all(c[0] == 7 for c in chunks))


class GateTest(unittest.TestCase):
    bands = {"human_max": 0.15, "generated_min": 0.75}

    def run_eval(self, score, text="", threshold=0.18):
        return scoring.evaluate_token_ids(lambda chunk: score, [1, 2], 0, text, threshold, self.bands)

    def test_pass_below_threshold(self):
        result = self.run_eval(0.05)
        self.assertTrue(result["pass"])
        self.assertEqual(result["band"], "human")
        self.assertEqual(result["score"], 0.05)

    def test_fail_at_threshold(self):
        self.assertFalse(self.run_eval(0.18)["pass"])

    def test_hard_tell_fails_low_score(self):
        result = self.run_eval(0.05, text="One — two")
        self.assertFalse(result["pass"])
        self.assertEqual(result["hard_tells"], {"em-dash": 1})

    def test_soft_tell_does_not_fail(self):
        result = self.run_eval(0.05, text="Delve into the paradigm")
        self.assertTrue(result["pass"])
        self.assertGreater(result["soft_tells"].get("vocab", 0), 0)

    def test_max_chunk_wins(self):
        result = scoring.evaluate_token_ids(lambda chunk: 0.9 if len(chunk) > 2 else 0.01, [1, 2, 3], 0, "", 0.18, self.bands)
        self.assertEqual(result["score"], 0.9)
        self.assertFalse(result["pass"])

    def test_threshold_is_honored(self):
        self.assertTrue(self.run_eval(0.2, threshold=0.35)["pass"])
        self.assertFalse(self.run_eval(0.2, threshold=0.18)["pass"])


class HttpContractTest(unittest.TestCase):
    TOKEN = "test-token-123"

    def setUp(self):
        import hashlib

        import app as service

        self.service = service
        service.TOKEN_DIGEST = hashlib.sha256(self.TOKEN.encode()).digest()
        self.server = service.ThreadingHTTPServer(("127.0.0.1", 0), service.Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.thread.join(timeout=5)

    def call(self, path, payload=None, token=TOKEN):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(payload).encode() if payload is not None else None,
            headers={"Authorization": f"Bearer {token}"} if token else {},
            method="POST" if payload is not None else "GET",
        )
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_healthz_needs_no_auth(self):
        status, body = self.call("/healthz", token=None)
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_score_contract_with_stubbed_model(self):
        fake = {
            "score": 0.42, "mean_score": 0.4, "chunks": 1, "band": "ai-edited",
            "threshold": 0.18, "hard_tells": {"em-dash": 1}, "soft_tells": {},
            "pass": False, "model": "fake", "revision": "fake",
        }
        self.service.SCORE_TEXT = lambda text, threshold: dict(fake, threshold=threshold)
        try:
            status, body = self.call("/score", {"text": "hello — world"})
        finally:
            self.service.SCORE_TEXT = None
        self.assertEqual(status, 200)
        self.assertEqual(body["score"], 0.42)
        self.assertFalse(body["pass"])
        self.assertEqual(body["hard_tells"], {"em-dash": 1})

    def test_score_rejects_bad_token(self):
        status, body = self.call("/score", {"text": "hello"}, token="wrong")
        self.assertEqual(status, 401)

    def test_score_rejects_empty_text(self):
        status, _ = self.call("/score", {"text": "   "})
        self.assertEqual(status, 400)

    def test_score_rejects_bad_threshold(self):
        status, _ = self.call("/score", {"text": "hello", "threshold": 5})
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
