# PostgreSQL consumer replay drill

Run this drill in a disposable staging schema. It requires Python 3.9 or later
with psycopg 3, PostgreSQL 16, and the repository's `schema.sql`, `outbox.sql`
and `outbox_banner.sql` installed as `t4_consumer`. Start with empty
`items`, `outbox` and `outbox_replay` tables. Use the role that installed the
rehearsal SQL, and export `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` and
`PGPASSWORD` for that staging connection.

If staging already has the schema, run this from the repository root.

```bash
python3 tools/pg_rehearsal/consumer.py
```

For a fresh disposable database, install the schema before running the drill.

```bash
set -o pipefail
sed 's/dataops_v1/t4_consumer/g' \
  tools/pg_rehearsal/schema.sql \
  tools/pg_rehearsal/outbox.sql \
  tools/pg_rehearsal/outbox_banner.sql | psql -X -v ON_ERROR_STOP=1
python3 tools/pg_rehearsal/consumer.py
```

A synthetic Card insert enqueues site-publish, livestream and guest-intake.
An explicit banner request enqueues card-banner and its queue message.
Worker subprocesses claim committed leases and send HTTP to a capture sink
bound to `127.0.0.1` on an ephemeral port. The sink rejects the first livestream
request with HTTP 503. Each worker that receives an initial success then exits
before acknowledging its intent. The coordinator advances the fixture's retry
and lease timestamps after checking that the live leases and delayed retry
cannot be claimed. Replacement workers reclaim the intents with new attempt
tokens and resend the same idempotency keys. PostgreSQL rejects acknowledgments
and failure reports that use the expired workers' tokens.

The sink keeps its delivery ledger in memory across worker exits. The drill
requires four completed intents, nine HTTP requests, four logical deliveries,
four deduplicated resends, and one retryable 503. It also reapplies the
original Card insert and banner request with their original replay IDs and
requires zero new intents. The JSON result is printed on success and the
synthetic rows and replay receipts remain in PostgreSQL for inspection. Use
a fresh empty `t4_consumer` schema to run it again.
