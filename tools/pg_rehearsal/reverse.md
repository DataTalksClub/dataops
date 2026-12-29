# Reverse ledger rehearsal

Run from the repository root with the root and `tools/pg_rehearsal/canary-pg-deps`
dependencies installed. The PostgreSQL migration role needs DDL and DML access in
the dedicated `t4_reverse` staging schema. Prepare that schema once from the
repository schema on the rehearsal database using the exported `PGHOST`, `PGPORT`,
`PGUSER`, `PGDATABASE`, and `PGPASSWORD` variables.

```sh
sed 's/dataops_v1/t4_reverse/g' tools/pg_rehearsal/schema.sql | psql -X -v ON_ERROR_STOP=1
```

With a cached DynamoDB Local Docker image, start a dedicated in-memory receiver.

```sh
docker run --pull never --rm -d --name t4-reverse-local -p 127.0.0.1:38049:8000 amazon/dynamodb-local:latest -jar DynamoDBLocal.jar -inMemory -sharedDb
REVERSE_DYNAMO_ENDPOINT=http://127.0.0.1:38049 node tools/pg_rehearsal/reverse.mjs
docker stop t4-reverse-local
```

The drill refuses receiver endpoints outside `127.0.0.1` and uses fixture
credentials and a new table for every run. It deletes the receiver table on
exit. The PostgreSQL trigger reserves synthetic Task, Card, and audit keys
containing the run UUID. The fenced run, synthetic rows, and ledger stay in
`t4_reverse` so they can be inspected using the printed `runId`.
Rollback in the receiver reverses the replay against its original empty
baseline. The PostgreSQL rollback check aborts a separate synthetic write and
confirms its mutations, audit side effect, and occurrence disappear together.

The pass line reports four committed occurrences, 13 row changes, and six
logical receiver items at final parity. The drill checks that an in-flight
writer commits before the write fence completes and a later write fails. It
compares before and after images through every replay and rollback step,
including the synthetic audit events. The receiver stores the complete
DynamoDB attribute map in an image field and uses a DynamoDB transaction to
apply the images and occurrence receipt together. A conflicting image
cancels the affected occurrence and stops replay before later occurrences.
The drill restores the injected conflict, resumes replay, and repeats replay
and rollback to check idempotency.
