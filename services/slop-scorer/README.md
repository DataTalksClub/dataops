# slop-scorer

Long-running slop-scoring HTTP service for DataOps Promotion Review
(Hub intake a33bfa18, phase 2). It scores English draft copy with
**voi-slop-detect-380M (ONNX q8, CPU)** plus the slop-tells regex check —
the same metric as the Hetzner `slop-detect` CLI, not a new one. Standing
gate threshold is 0.18.

Runs on Contabo Coolify (contabo-a), not serverless: the 433 MB model stays
resident in the container. The DataOps Lambda calls `POST /score` over HTTPS
with a Bearer token and stores the result on the promo unit; if the service
is down the Review UI shows "score unavailable" instead of crashing.

## Sizing (AC5)

- Weights: 433 MB ONNX q8 (`model_quantized.onnx` + `_data`), same pin as
  `tools/slop-detect/install.sh`: `VoightKampffLabs/voi-slop-detect-380M`
  @ `a109d591b8b62541f362d873765900380b2bd0ea`.
- Runtime: ~2 GB RSS (380M params, onnxruntime CPU arena + tokenizer).
  contabo-a has 16 vCPU / 64 GB RAM with ~52 GB free — the model fits easily.
  Container memory limit is 4 GB to protect the shared box.

## Layout

- `app.py` — stdlib HTTP service (`GET /healthz`, `POST /score`).
- `scoring.py` — scoring core vendored from
  `bots-management/tools/slop-detect/slop_detect.py` (tells, chunking, band,
  gate). Verified bit-identical against the CLI (see parity check below).
- `download_model.py` — build-time weight fetch (pinned revision).
- `Dockerfile` — build context is this directory.
- `test_scorer.py` — stdlib unit tests, no model download
  (`python3 test_scorer.py`).

## Contract

`GET /healthz` (no auth) → `{"ok": true, "model", "revision", "loaded"}`.

`POST /score` with `Authorization: Bearer $SLOP_SCORER_TOKEN` and JSON
`{"text": "...", "threshold": 0.18?}` → `{"score", "mean_score", "band",
"threshold", "hard_tells", "soft_tells", "pass", "chunks", "model",
"revision"}`. Empty text → 400, bad token → 401, text over 200k chars → 413.

## Deploy (Coolify, contabo-a)

The app builds from this repo (`DataTalksClub/dataops`, dockerfile pack,
base `/services/slop-scorer`) at `https://slop-scorer.dtcdev.click`.
`SLOP_SCORER_TOKEN` is a Coolify env var (shown once); the same value lives
in the DataOps secret `promotion.slop-scorer-token` for the Lambda.

Recreate or redeploy via the Coolify API from Hetzner, e.g. redeploy:
`POST /api/v1/deploy?uuid=<app-uuid>&force=true` with the `coolify.hetzner-ops`
token. Health: `GET https://slop-scorer.dtcdev.click/healthz`.

## Parity check

Score fixtures with both implementations and compare (excluding `name` and
`reasons`, which are CLI-only fields):

```bash
SLOP_DETECT_MODEL_DIR=~/.local/share/slop-detect/model \
PYTHONPATH=bots-management/tools/slop-detect:services/slop-scorer \
~/.local/share/slop-detect/venv/bin/python parity_check.py
```

Both fixtures matched on 2026-12-12.
