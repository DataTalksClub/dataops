#!/usr/bin/env python3
"""Exercise the installed t4_consumer outbox against a loopback HTTP sink."""

import json
import multiprocessing
import os
from collections import Counter
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import psycopg
from psycopg.rows import namedtuple_row
from psycopg.types.json import Jsonb


CARD_ID = "synthetic-consumer-card"
CARD_KEY = f"CARD#{CARD_ID}"
GUEST_ID = "a" * 64
BANNER_ID = "b" * 64
BANNER_KEY = f"BANNERJOB#{BANNER_ID}"
FIXTURE_TIME = "2026-01-01T00:00:00Z"
LEASE_SECONDS = 120
RETRY_SECONDS = 120
CRASH_EXIT = 73
KINDS = {
    "site-publish": CARD_ID,
    "livestream": CARD_ID,
    "guest-intake": GUEST_ID,
    "card-banner": BANNER_ID,
}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def connect():
    settings = ("PGHOST", "PGPORT", "PGUSER", "PGDATABASE")
    missing = [setting for setting in settings if not os.environ.get(setting)]
    require(not missing, f"set the database environment variables: {', '.join(missing)}")
    return psycopg.connect(
        autocommit=True,
        row_factory=namedtuple_row,
        connect_timeout=5,
        options="-c search_path=pg_catalog -c statement_timeout=15000 -c lock_timeout=5000",
    )


def scalar(db, sql, args=()):
    return db.execute(sql, args).fetchone()[0]


def enqueue_fixture(db, replay=False):
    card = {
        "PK": {"S": CARD_KEY},
        "SK": {"S": CARD_KEY},
        "id": {"S": CARD_ID},
        "title": {"S": "Synthetic consumer replay"},
        "publicSite": {"M": {"requestedAt": {"S": FIXTURE_TIME}}},
        "livestream": {"M": {"mode": {"S": "enabled"}}},
        "guestIntake": {"M": {"jobId": {"S": GUEST_ID}, "status": {"S": "queued"}}},
    }
    banner = {
        "PK": {"S": BANNER_KEY},
        "SK": {"S": BANNER_KEY},
        "id": {"S": BANNER_ID},
        "cardId": {"S": CARD_ID},
        "state": {"S": "queued"},
        "updatedAt": {"S": FIXTURE_TIME},
    }
    with db.transaction():
        if replay:
            # Reinsert the exact original image so the INSERT qualifies again.
            deleted = db.execute(
                "DELETE FROM t4_consumer.items WHERE source = 'cards' AND pk = %s AND sk = %s",
                (CARD_KEY, CARD_KEY),
            )
            require(deleted.rowcount == 1, "synthetic card missing before source replay")
        db.execute("SET LOCAL dataops.baseline = 'off'")
        db.execute("SET LOCAL dataops.replay_id = 'synthetic-card-insert'")
        db.execute(
            "INSERT INTO t4_consumer.items (source, pk, sk, item) VALUES ('cards', %s, %s, %s)",
            (CARD_KEY, CARD_KEY, Jsonb(card)),
        )
        banner_intent = scalar(
            db,
            "SELECT t4_consumer.outbox_banner_enqueue('synthetic-banner-request', %s)",
            (Jsonb(banner),),
        )
        require((banner_intent is None) == replay, "unexpected banner enqueue result")


class CaptureSink(HTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), CaptureHandler)
        self.deliveries = {}
        self.responses = Counter()
        self.fail_livestream_once = True


class CaptureHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        kind = self.path.removeprefix("/")
        key = self.headers["Idempotency-Key"]
        if kind not in KINDS or not key or not key.isdecimal():
            self.send_error(400)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        delivery = (kind, body)
        if kind == "livestream" and self.server.fail_livestream_once:
            self.server.fail_livestream_once = False
            status = 503
        elif key not in self.server.deliveries:
            self.server.deliveries[key] = delivery
            status = 201
        else:
            status = 200 if self.server.deliveries[key] == delivery else 409
        self.server.responses[(key, status)] += 1
        self.send_response(status)
        self.end_headers()


def claim(db):
    # The autocommit connection commits the lease before sending HTTP.
    return db.execute(
        "SELECT * FROM t4_consumer.outbox_claim(1, %s)", (LEASE_SECONDS,)
    ).fetchone()


def complete(db, job):
    return scalar(
        db, "SELECT t4_consumer.outbox_complete(%s, %s)", (job.id, job.attempts)
    )


def fail(db, job, error, delay):
    return scalar(
        db,
        "SELECT t4_consumer.outbox_fail(%s, %s, %s, %s, true)",
        (job.id, job.attempts, error, delay),
    )


def send_to_sink(db, job, port):
    if job.kind == "card-banner":
        payload = scalar(
            db,
            "SELECT message FROM t4_consumer.outbox_banner_messages WHERE outbox_id = %s",
            (job.id,),
        )
    else:
        payload = {"targetId": job.target_id, "source": job.source, "pk": job.pk, "sk": job.sk}

    # HTTPConnection goes straight to loopback and neither uses proxies nor follows redirects.
    client = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        client.request(
            "POST",
            f"/{job.kind}",
            body=json.dumps(payload),
            headers={"Idempotency-Key": str(job.id), "Content-Type": "application/json"},
        )
        with client.getresponse() as response:
            response.read()
            return response.status
    finally:
        client.close()


def worker_with_crash(port):
    with connect() as db:
        job = claim(db)
        require(job is not None, "worker found no intent")
        status = send_to_sink(db, job, port)
        if status == 503:
            require(fail(db, job, "synthetic-http-503", RETRY_SECONDS), "retry was rejected")
            return
        require(status == 201, f"first delivery for {job.kind} returned HTTP {status}")
        # Simulate the worker dying after the sink committed, before invoking complete.
        os._exit(CRASH_EXIT)


def run_crashing_worker(port):
    process = multiprocessing.get_context("spawn").Process(target=worker_with_crash, args=(port,))
    process.start()
    try:
        process.join(timeout=25)
        require(not process.is_alive(), "worker timed out")
        require(process.exitcode in (0, CRASH_EXIT), f"unexpected worker exit {process.exitcode}")
        return process.exitcode
    finally:
        if process.is_alive():
            process.kill()
            process.join()
        process.close()


def queue(db):
    return db.execute("SELECT * FROM t4_consumer.outbox ORDER BY id").fetchall()


def exercise(db, sink):
    enqueue_fixture(db)
    original = queue(db)
    require(
        len(original) == len(KINDS) and {job.kind: job.target_id for job in original} == KINDS,
        "SQL did not enqueue exactly the four expected intents",
    )
    exits = Counter(run_crashing_worker(sink.server_port) for _ in original)
    require(exits == {CRASH_EXIT: 3, 0: 1}, "expected three crashes and one retryable failure")
    require(claim(db) is None, "active leases or delayed retry were claimable")
    jobs = {job.kind: job for job in queue(db)}
    livestream = jobs["livestream"]
    require(
        (livestream.state, livestream.attempts, livestream.last_error)
        == ("pending", 1, "synthetic-http-503"),
        "livestream failure was not scheduled for retry",
    )

    # Move only this fixture's timestamps so failures and expiry can be tested without sleeps.
    db.execute(
        "UPDATE t4_consumer.outbox SET available_at = clock_timestamp() WHERE id = %s",
        (livestream.id,),
    )
    require(run_crashing_worker(sink.server_port) == CRASH_EXIT, "livestream retry did not crash")

    crashed = {job.id: job for job in queue(db)}
    require(
        all(
            job.state == "leased" and job.attempts == (2 if job.kind == "livestream" else 1)
            for job in crashed.values()
        ),
        "crashed workers did not leave the expected leases",
    )
    require(len(sink.deliveries) == len(KINDS), "a crashed worker did not leave a captured delivery")
    require(claim(db) is None, "a crashed worker's active lease was claimable")
    db.execute(
        "UPDATE t4_consumer.outbox SET lease_until = clock_timestamp() WHERE id = ANY(%s)",
        (list(crashed),),
    )
    for old in crashed.values():
        require(not complete(db, old), f"expired worker acknowledged {old.kind}")

    for _ in original:
        job = claim(db)
        require(job is not None and job.id in crashed, "expected to reclaim a crashed intent")
        old = crashed[job.id]
        require(job.attempts == old.attempts + 1, f"attempt token did not advance for {job.kind}")
        require(not complete(db, old), f"stale worker acknowledged {job.kind}")
        require(not fail(db, old, "synthetic-stale-worker", 0), f"stale worker retried {job.kind}")
        require(send_to_sink(db, job, sink.server_port) == 200, f"replay did not deduplicate {job.kind}")
        require(complete(db, job), f"replacement worker could not acknowledge {job.kind}")
        require(not complete(db, job), f"second acknowledgment succeeded for {job.kind}")

    done = queue(db)
    require(
        [(job.id, job.state, job.attempts) for job in done]
        == [(job.id, "done", 3 if job.kind == "livestream" else 2) for job in original],
        "queue did not settle with the expected attempts",
    )
    enqueue_fixture(db, replay=True)
    require(queue(db) == done and claim(db) is None, "source replay re-enqueued an intent")
    require(
        scalar(db, "SELECT count(*) FROM t4_consumer.outbox_replay") == 2,
        "expected one durable card receipt and one durable banner receipt",
    )

    expected_responses = Counter()
    expected_deliveries = {}
    for job in original:
        key = str(job.id)
        expected_responses.update([(key, 201), (key, 200)])
        if job.kind == "livestream":
            expected_responses[(key, 503)] = 1
        payload = (
            {"schema": "dataops.card-banner.v1", "jobId": BANNER_ID}
            if job.kind == "card-banner"
            else {"targetId": KINDS[job.kind], "source": "cards", "pk": CARD_KEY, "sk": CARD_KEY}
        )
        expected_deliveries[key] = (job.kind, payload)
    require(sink.responses == expected_responses, "unexpected HTTP attempts at the capture sink")
    require(sink.deliveries == expected_deliveries, "wrong or duplicate logical deliveries")

    return [
        {"id": job.id, "kind": job.kind, "state": job.state, "attempts": job.attempts}
        for job in done
    ]


def main():
    with connect() as db:
        require(
            scalar(db, "SELECT pg_try_advisory_lock(41904, 1)"),
            "another consumer drill holds its database lock",
        )
        require(
            scalar(db, """
                SELECT NOT EXISTS (SELECT FROM t4_consumer.items)
                   AND NOT EXISTS (SELECT FROM t4_consumer.outbox)
                   AND NOT EXISTS (SELECT FROM t4_consumer.outbox_replay)
            """),
            "t4_consumer.items, outbox, and outbox_replay must start empty",
        )
        with CaptureSink() as sink:
            thread = Thread(target=sink.serve_forever)
            thread.start()
            try:
                done = exercise(db, sink)
            finally:
                sink.shutdown()
                thread.join()

    print(json.dumps({
        "result": "passed",
        "schema": "t4_consumer",
        "intents": done,
        "http_requests": sum(sink.responses.values()),
        "logical_deliveries": len(sink.deliveries),
        "deduplicated_deliveries": sum(n for (_, status), n in sink.responses.items() if status == 200),
        "retryable_http_failures": sum(n for (_, status), n in sink.responses.items() if status == 503),
        "source_replay_new_intents": 0,
    }, indent=2))


if __name__ == "__main__":
    main()
