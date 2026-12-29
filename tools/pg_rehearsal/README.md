# DataOps PostgreSQL rehearsal

These tools exercise a private baseline in a disposable PostgreSQL 16 database.
They have no deployment hooks. Keep all identifiers, exports and credentials
outside the repository. Use a private socket or authenticated tunnel, an
isolated database ending in `_rehearsal`, and an owner with no access to live
databases. Disable statement and parameter logging, external delivery and
application access. Never attach production workers to a copy.

## Isolated staging schema

The default guard requires a database name ending in `_rehearsal`. In a
dedicated staging database with a fixed name, use a fresh schema owned by
the migration role. Deny application roles usage and all object privileges
on `dataops_v1`, including inherited defaults. Verify those denials with the
actual pooled login before loading. Keep synthetic canaries in their own
schema. Set a unique UUID marker on the **empty** baseline schema with
`COMMENT ON SCHEMA dataops_v1 IS 'dataops-rehearsal:<uuid>'`. Supply that
UUID as `--staging-id` to the importer. This option requires an exact match
and schema ownership, even in a database with the rehearsal suffix. Retire
the marker with `COMMENT ON SCHEMA dataops_v1 IS NULL` after verification.
Never mark a production schema. Run the integration tests only in a local
disposable database with the suffix.

## Load a common point in time

1. Obtain approved full DynamoDB JSON PITR exports for tasks, cards, files,
   artifacts, users, templates and audit-events at the same UTC second, in
   separate prefixes of one private encrypted staging bucket. Keep the export
   identifiers in the operator environment. The importer takes one JSON array
   per line on stdin, e.g. `["tasks","<export ARN>"]`. It only calls DescribeExport
   and reads objects. For knowledge metadata also grant version listing and
   read access to the versioned active pointer and immutable publications.
2. Select the disposable database through libpq. Run the following in this
   directory, passing the seven records on stdin to the last command.

```sh
psql -X -v ON_ERROR_STOP=1 -f schema.sql -f outbox.sql -f outbox_banner.sql
uv run --with boto3 --with 'psycopg[binary]' python -m unittest -v test_import
uv run import_snapshot.py --region REGION --table-prefix PREFIX --knowledge-bucket BUCKET
```

3. Run `psql -X -v ON_ERROR_STOP=1 -f reconcile.sql`. Require matching row counts and hash ranges and zero baseline outbox
   entries. Check the typed views separately. A physical tasks row can be
   auxiliary state. Compare task IDs, owner/assignee and upstream room
   mappings, ordering at page boundaries, history, file associations and
   draft versions with the source. Run synthetic SQL tests on an empty
   database, separate from the copy.

The loader verifies export identities, shard checksums and counts. It holds
one compressed shard at a time and per-table key digests in memory. COPY
preserves the AttributeValue envelope including numeric strings, base64,
sets, explicit NULL and absent attributes. Duplicate keys fail. The
transaction upserts, reads back every key and value, and compares SHA-256
digests grouped by the first byte of the partition-key hash. Extra target
rows abort the load. Use a fresh database for a different baseline. PostgreSQL
jsonb rejects embedded U+0000, which fails the transaction without stripping
data. The optional knowledge check covers active metadata and the referenced
manifest only. It excludes blob bytes, prior publications and protected
archives. Test version retention, restore, file access and URL expiry separately.

## Session fence and authority

Sessions have no PITR. Never put live session credentials into rehearsal
fixtures. At an approved window, fence sign-in, callback, refresh, logout,
revocation and every other session writer, drain in-flight requests and
record UTC time. Keep the old authority available for read checks. Suppress
touch-on-read. Stream a throttled, strongly consistent, paginated scan over
a private connection directly to the restricted destination. Preserve keys,
expiry and revocation state. Reject expired records using both the application
expiry and TTL clock at read time. DynamoDB TTL removal is asynchronous and
can continue during the fence. Recheck the surviving key set at a common
clock, reconcile intervening expirations and verify revoked, expired and
disabled identities stay denied. Schedule target expiry cleanup. Abort on
any unexplained difference. Forced reauthentication requires explicit owner
agreement and coordinated invalidation on both sides.

This baseline has no change capture. Before any real migration start durable
capture **before** the baseline for writes, deletes and TTL, checkpoint each
source, and stay inside stream retention. Fence all writers including MCP,
schedulers and upstream integrations. Preserve idempotency keys and pause
mail and side effects at recorded occurrence IDs. Drain through a common
watermark, reconcile deletes, repeat digests and canaries, and prove restore
and reverse replay before asking for a window. Keep one writer. If rollback
is needed after destination writes, fence again and replay the reverse ledger
with delivery deduplication before reopening. Keep writes closed on failure.
