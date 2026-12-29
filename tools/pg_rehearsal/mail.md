# PostgreSQL email outbox rehearsal

Run from the repository root with the workspace dependencies and
`tools/pg_rehearsal/canary-pg-deps` dependencies already installed. Use a
staging or local PostgreSQL 16 database. Export `PGHOST`, `PGPORT`, `PGUSER`,
`PGDATABASE` and `PGPASSWORD` for the migration role. The role needs access
to `t4_mail.items` and DDL rights in `t4_mail`. The rehearsal uses the
normal PostgreSQL client environment for connection options.

For a fresh staging database, install the schema once. Skip this step when
the supervisor has already installed it.

```sh
set -o pipefail
sed 's/dataops_v1/t4_mail/g' tools/pg_rehearsal/schema.sql | psql -X -v ON_ERROR_STOP=1
```

With those environment variables still exported, run:

```sh
node tools/pg_rehearsal/mail.mjs
```

The command exits nonzero if any assertion fails. It prints a run UUID and a
`PASS mail rehearsal` completion line. Each invocation gets its own storage
namespace, so it can be repeated against an already prepared schema. It adds
three rehearsal tables under `t4_mail` and retains the synthetic evidence.

## What the drill covers

- The real governed enqueue route renders an in-memory template and writes
  the outbox item and first revision through the real repository. Repeating a
  stable occurrence key returns the existing item. Reusing the key with
  changed copy gives a conflict. After delivery, replay through a new
  PostgreSQL connection returns the same item, and another drain preserves its
  receipt and single revision.
- A paused scheduler leaves the queue untouched. A pause and resume between
  claim and synthetic submission fences the old epoch at the capture
  boundary. The runtime schedules a retry, respects its deadline and reuses
  the same day's pacing slot. The repository also rejects stale versions and
  grants only one claim to two competing workers.
- The real delivery path constructs MIME and passes it to the capture
  transport. A confirmed delivery produces a runtime receipt linked to the
  synthetic provider ID in PostgreSQL.
- An accepted submission with a lost response stays unknown while lookup is
  unavailable. Lookup by the original Message-ID settles the receipt without
  another submission. A definitively absent Message-ID permits a later
  attempt with a new Message-ID.
- An abandoned worker's claim stays protected until lease expiry. The next
  drain reconciles that attempt before sending. Definite rejections back off
  until retry exhaustion and persist a terminal failure with no receipt.

The PostgreSQL adapter implements the subset of document commands exercised by
the drill, using the rehearsal schema's AttributeValue storage. It keeps
repository transactions and conditional writes atomic per run. The rehearsal
owns the pause gate and epoch. The runtime owns claims, scheduling,
reconciliation and receipt state. Authentication, private templates,
suppression configuration and ancillary CRM, Task and attachment integrations
use isolated fixtures. The in-process broker and Gmail responses use the
runtime's fetch injection seam. The transport recognizes only fixture
requests and accepts a single reserved `example.invalid` recipient. All
provider outcomes are synthetic. A successful run finishes with its gate
paused.

## Evidence

In `psql`, set `run_id` to the printed UUID and inspect:

```sql
SELECT paused, completed FROM t4_mail.mail_runs WHERE id = :'run_id'::uuid;

SELECT outcome, count(*) FROM t4_mail.mail_submissions
WHERE run_id = :'run_id'::uuid GROUP BY outcome ORDER BY outcome;

SELECT outcome, count(*) FROM t4_mail.mail_lookups
WHERE run_id = :'run_id'::uuid GROUP BY outcome ORDER BY outcome;

SELECT sk, item #>> '{status,S}' AS status,
       item #>> '{receipt,M,messageId,S}' AS provider_id
FROM t4_mail.items
WHERE source = 'mail-rehearsal:' || :'run_id' AND pk = 'EMAILQ'
  AND starts_with(sk, 'ITEM#')
ORDER BY sk;
```
