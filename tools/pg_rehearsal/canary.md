# DataOps rehearsal HTTP canaries

## Run the local handler check

From the repository root with Node 24 and the repository's npm dependencies installed:

```sh
node --import tsx --test tools/pg_rehearsal/canary-local.test.mts
```

The test starts the DataOps Lambda HTTP handler, standalone MCP handler, synthetic issuer and in-memory Dynalite on ephemeral loopback ports. It uses signed synthetic bearer tokens with normal auth enforcement, a temporary local file store, and test fixtures. It checks Task creation, versioned assignment to an operator, completion by that operator and readback in two Cards. It also checks denied cross-Card movement, authenticated MCP Task reads, anonymous and invalid-token MCP refusals, upstream authorization through MCP, Task and library file authorization and bytes, and the legacy podcast and webinar redirects with their query preserved. The run verifies that it can delete its synthetic Tasks and that they are gone.

DataOps authorizes Card administration by owner and role. The local cross-Card check covers Card administration. The test also runs the full staging CLI against a synthetic two-room ingress wrapping the same real handlers. That run exercises the runner and both denial paths with fixture policy. Use the staging gate below to verify a deployed room ingress.

## Run the two-room check with PostgreSQL

Use an isolated PostgreSQL 16 rehearsal database, or reach it through a local tunnel to the rehearsal transaction pool. Provide a dedicated, empty `dataops_canary.items` table with the same columns, constraints and primary key as `dataops_v1.items`. Give the canary role schema usage and only SELECT, INSERT, UPDATE and DELETE on the canary table. Set `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` and `PGPASSWORD` in the environment. The database client uses plain PG protocol on this connection, so use the local database or the secured tunnel endpoint.

```sh
npm ci --prefix tools/pg_rehearsal/canary-pg-deps
DATAOPS_CANARY_STORAGE=pg node --import tsx --test tools/pg_rehearsal/canary-local.test.mts
```

Both the local Card checks and the full two-room staging runner use the real API and MCP handlers with synthetic credentials, the fixture room policy and temporary local file storage. In PG mode every storage command goes through the test adapter to `dataops_canary.items`. The adapter stores DynamoDB AttributeValue maps in JSONB, accepts only the command shapes used by this canary and fails the run on any unsupported command. Multi-row writes use a single SQL transaction. SQL queries use unnamed statements and require no session state, so PgBouncer can run in transaction mode with prepared-statement tracking disabled.

Look for four `PASS SQL room` lines per room. The runner compares SQL state to the HTTP Task at creation, assignment and completion, checks Card counts and lifecycle audit actions, and verifies that the Task row is absent after HTTP deletion. Teardown deletes the fixture and audit rows by their recorded keys and verifies zero remaining rows. The runner reserves the empty table before seeding and performs no DDL. If the process is forcibly terminated, inspect the dedicated table for leftover synthetic fixtures and have the rehearsal operator reset it before rerunning.

### Route the staging phase through a private proxy

With the same PostgreSQL fixture setup, provide all four settings below. Use distinct local ports. The API and MCP fixtures listen on the two fixed IPv4 loopback ports. Set up SSH local forwards from the proxy origin ports to the separate staging proxy's API and MCP listeners, and SSH reverse forwards from the proxy upstream ports back to the respective fixture ports. Keep all listeners on loopback.

```sh
DATAOPS_CANARY_STORAGE=pg \
DATAOPS_CANARY_API_PORT=18481 \
DATAOPS_CANARY_MCP_PORT=18482 \
DATAOPS_CANARY_API_PROXY_ORIGIN=http://127.0.0.1:18491 \
DATAOPS_CANARY_MCP_PROXY_ORIGIN=http://127.0.0.1:18492 \
node --import tsx --test tools/pg_rehearsal/canary-local.test.mts
```

Forward the original method, path and query, body, Authorization header, response status and response headers. This includes room mounts, signed file queries, redirects and refusal responses. Preserve the MCP proxy origin's host and port in `Host` or `X-Forwarded-Host`, and use HTTP as the forwarded scheme so the MCP handler enforces the correct token audience. The fixture handlers supply the rehearsal environment and room response headers.

The local Card checks run directly against the fixtures. During the two-room staging phase, the runner uses both proxy origins and the MCP handler sends its upstream requests through the API proxy origin. Look for `PASS private staging ingress for API, MCP and MCP-to-API traffic` after the SQL and room assertions pass. The fixture still supplies the synthetic room policy. Use the staging gate below to verify room authorization on a deployed application.

## Run the staging gate

Use a disposable staging installation populated with synthetic data. Bind the API ingress and MCP ingress to two explicit IPv4 loopback ports. The runner requires `x-dataops-canary-environment: staging` on all responses, including refusals and redirects. Set this header only at the staging ingress. Its health checks use unauthenticated `GET /api/health` and `GET /health` before sending credentials. The MCP health response must identify `dataops-mcp` and report the exact configured loopback API origin as its upstream. Use a staging issuer that issues the MCP token for the audience the staging proxy enforces, and configure the API to accept that audience when MCP forwards the token.

The staging API ingress must expose two authenticated room mounts at `/rooms/<roomId>`. Each mount must report `x-dataops-canary-room: <roomId>`, including on a denial, and forward paths such as `/rooms/first/api/tasks/<id>` to the real application's `/api/tasks/<id>` handler after checking the room boundary. The mounts must expose health, identity, Card reads and the Task collection and item routes. A room operator attempting to read another room's Task through either mount must receive HTTP 403 with JSON code `room_forbidden` and no Task data. This requires binding the requested resource to a room, including when accessed by ID through the caller's own mount. Staging preflight fails if either mounted health route is missing or fails the room attestation. The runner has no fallback that treats Cards as rooms.

Provide a JSON file with fixture IDs and loopback origins. IDs below are examples.

```json
{
  "apiOrigin": "http://127.0.0.1:18080",
  "mcpOrigin": "http://127.0.0.1:18081",
  "roomIds": ["canary-first", "canary-second"],
  "adminId": "canary-admin",
  "operatorId": "canary-first-operator",
  "secondOperatorId": "canary-second-operator",
  "cardIds": ["canary-first-card", "canary-second-card"],
  "taskFileId": "canary-task-file",
  "libraryFileId": "canary-library-file",
  "podcastDocId": "canary-podcast-doc",
  "webinarDocId": "canary-webinar-doc"
}
```

- The admin must be available in both rooms. Give each operator access to its own room only. Use two ordinary staging Cards with titles beginning with `Postgres rehearsal `, in the same order as the room IDs, each owned by its room operator. Use an empty Template and disable jobs and delivery integrations for the disposable installation.
- Seed a regular Task file and a file with `taskId: "library"`, each named `pg-canary.txt`, containing `Synthetic DataOps rehearsal file.` plus LF. The operator must be able to read and mint a download link for the Task file. Only the admin should be able to read or mint a link for the library file. The runner checks bytes through same-origin content routes. For HTTPS object URLs it checks link issuance and expiry without requesting the object.
- Seed an ordinary synthetic podcast document and webinar document whose older `/sponsor-docs/<id>` URLs redirect to their canonical paths. The test uses placeholder query values and inspects redirects without following them.
- Supply bearer credentials in `DATAOPS_CANARY_ADMIN_TOKEN`, `DATAOPS_CANARY_OPERATOR_TOKEN`, `DATAOPS_CANARY_SECOND_OPERATOR_TOKEN`, and `DATAOPS_CANARY_MCP_TOKEN`. Use the first room's operator identity for the MCP token. The fixture file contains only IDs and origins.
- Supply `DATAOPS_CANARY_EXISTING_FILE_LINK` with the unexpired relative `/api/files/<taskFileId>/content?expires=…&mac=…` link issued for the synthetic Task file by the previous staging deployment. The runner checks the same link before and after the Task mutations, then verifies rejection of a modified link. The local handler test changes the linked Task itself. DataOps local-dev link signatures are process-scoped today, so restarting that signer can fail the old-link gate. A staging installation that only issues external object URLs cannot satisfy this same-origin link gate as configured.

```sh
node tools/pg_rehearsal/canary.mjs --staging /path/to/fixture-config.json
```

The script exits nonzero on any failed check. It logs the unique Task description marker for each run. It attempts cleanup even after a failed assertion, checking the description and current version before deleting only Tasks created in that run. If a create response was lost, search staging for that marker to find any Task that committed without a returned ID. Task history and operational logs produced by exercising the real handlers can persist until the disposable environment is reset.
