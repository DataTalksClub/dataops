# Long-running slop scorer (Coolify, contabo-a). CPU-only ONNX, model baked in.
# Build context is this directory: `docker build services/slop-scorer`
# (Coolify: base_directory /services/slop-scorer).
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    SLOP_SCORER_PORT=8080 \
    SLOP_SCORER_MODEL_DIR=/srv/model

WORKDIR /srv

COPY requirements.txt /srv/requirements.txt
# curl is the container healthcheck probe (Coolify runs curl against /healthz).
RUN apt-get update && apt-get install -y --no-install-recommends curl \
  && rm -rf /var/lib/apt/lists/* \
  && pip install --no-cache-dir -r /srv/requirements.txt

COPY download_model.py /srv/download_model.py
RUN python /srv/download_model.py /srv/model

COPY scoring.py app.py /srv/

EXPOSE 8080

CMD ["python", "/srv/app.py"]
