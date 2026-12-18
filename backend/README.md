# DataOps Backend

Single TypeScript backend for DataTalks.Club operations: tasks, workflow
cards, recurring work, files, artifacts, docs content API,
search, and portal/auth. There is no built-in assistant; external assistants
use the same work API as the UI.

This directory is an internal DataOps runtime surface. Operators should
experience it through the unified DataOps operations workspace, not as a
separate task product.

## Tech Stack

- **Backend**: AWS Lambda (TypeScript/Node.js)
- **Database**: DynamoDB execution tables owned by the DataOps stack
- **Frontend**: SPA with vanilla JavaScript for local/module workflows
- **Deployment**: single Lambda served from one Function URL

## Sponsor lead intake ownership

`POST /api/v1/intake/leads` receives the raw sponsor extraction array.
DataOps owns whitespace normalization, text limits, URL normalization,
hallucinated URL removal and first-wins deduplication by URL (or normalized
name when no URL remains). Nameless entries are dropped. The twenty-sponsor
limit applies after cleanup; an empty result still records the issue.
Response lead/failure indices reference the original request array.

Extraction clients only wrap and forward their output. Deploy this receiver
before removing client-side cleansing. Cleanup preserves the former source
identity form so historical raw output and previously cleaned payloads replay
to the same records; content changes still produce idempotency conflicts.

## Local Development

### Prerequisites

- Node.js 18+
- npm

### Setup

```bash
# from the DataOps repository root
npm ci
```

Run installs from the repository root. DataOps uses top-level npm workspaces
(`backend/` and `cli/`), and the root `package-lock.json`
is the only committed npm lockfile.

### Run the dev server

```bash
npm run dev
```

This starts a local HTTP server on `http://localhost:3000` with an in-process
DynamoDB (dynalite). No Docker or external database is needed.

### Seed default templates

```bash
npm run seed:users
npm run seed
```

From the repository root, `npm run seed:backend` runs both default user and
template seeders.

## Repository-root commands

Use these from the DataOps repo root after `npm ci`:

| Command | Description |
|---------|-------------|
| `npm run dev:backend` | Start backend dev server with hot reload |
| `npm run test:backend` | Run backend unit tests |
| `npm run test:e2e:backend` | Run Playwright E2E tests |
| `npm run typecheck:backend` | Type-check source, tests, and scripts |
| `npm run build:backend` | Compile TypeScript and copy static assets |
| `npm run seed:backend` | Seed default local users and templates |
| `npm run validate:export:backend -- <export-dir>` | Validate a portable execution export |
| `npm run dry-run:import:backend -- <export-dir>` | Validate an import without writing data |
| `npm run restore:drill:backend -- --archive <file-or-s3-uri> --archive-checksum sha256:<hex>` | Verify an archive and generate restore evidence without writing production data |
| `npm run clean:backend` | Remove `backend/dist/` |

## Scripts

These package-local commands still work from inside `backend/` after the
root workspace install:

| Command | Description |
|---------|-------------|
| `npm run dev` | Start dev server with hot reload (tsx watch) |
| `npm start` | Start dev server (no watch) |
| `npm test` | Run all unit tests |
| `npm run test:e2e` | Run Playwright E2E tests |
| `npm run test:integration` | Run integration tests (Docker) |
| `npm run build` | Compile TypeScript to `dist/` and copy static assets |
| `npm run typecheck` | Type-check source, tests, and scripts |
| `npm run seed` | Seed default templates |
| `npm run seed:users` | Seed default local users |
| `npm run validate:export -- <export-dir>` | Validate a portable execution export |
| `npm run dry-run:import -- <export-dir>` | Validate an import without writing data |
| `npm run restore:drill -- --archive <file-or-s3-uri> --archive-checksum sha256:<hex>` | Verify and extract an archive, validate it, dry-run import it, and write restore evidence |
| `npm run clean` | Remove `dist/` directory |

### CRM follow-ups

Contacts and companies carry a direct follow-up (`follow_up_at` YYYY-MM-DD,
`follow_up_status` `open`|`done`, `follow_up_note` up to 2000 chars) so a
follow-up list lives in the CRM without a deal. Set it through
`POST /api/sponsor-crm/organizations/:id/followup` (or `/contacts/:id/followup`),
through record create/update, or with
`dataops crm company followup <id> --on YYYY-MM-DD` (same for `person`).
`GET /api/sponsor-crm/followups` returns open follow-up tasks (`items`) plus
open direct follow-ups (`records`); both honor `?due` / `?overdue` and exclude
do-not-contact.

## Testing

### Unit tests

```bash
npm test
```

Runs all unit tests in `tests/*.test.ts` using Node.js built-in test runner with tsx.

### E2E tests (Playwright)

```bash
# Install Playwright browser (first time only)
npx playwright install chromium

# Run all E2E tests
npm run test:e2e
```

The dev server starts automatically — no manual setup needed. Playwright is configured in `playwright.config.js` with `webServer` that auto-starts the local server.

#### Useful Playwright options

```bash
# Run a specific test file
npx playwright test e2e/canonical-route-parity.spec.js

# Run tests matching a name
npx playwright test -g "creates a task"

# Verbose output
npx playwright test --reporter=list

# Run with visible browser
npx playwright test --headed

# Debug mode (step through)
npx playwright test --debug
```

### Integration tests (Docker)

```bash
npm run test:integration
```

Requires Docker. Runs the Lambda handler in a container against DynamoDB Local.

## Build

```bash
npm run build
```

Compiles TypeScript to `dist/` (CommonJS), verifies the runtime boundary, then
copies the canonical `frontend/` app into the artifact and verifies it. The
production Lambda handler entry point is `dist/handler.handler`.

## Project Structure

```
src/
  db/          - DynamoDB data layer
  identity/    - Verified actor resolution, safe team/work projections, owner filters
  routes/      - Route handlers for tasks, cards, templates, artifacts, intake, and files
  router.ts    - Request routing
  handler.ts   - Lambda entry point
  types.ts     - Shared TypeScript interfaces
scripts/       - Dev server, seed, migration, and export scripts
tests/         - Unit tests (node:test)
e2e/           - Playwright E2E tests
```

## Identity, team visibility, and the work authorization boundary

Every interactive Task/Card/team request resolves one verified actor through
`src/identity/actor.ts`. Identity comes from the browser cookie session, a
bearer session, or an API token; a deleted, disabled, missing-role, or
unsupported-role actor is refused before any read or write. Interactive routes
never fall back to `system`, `portal-admin`, a requested owner, or an assignee.

- `GET /api/me` returns the signed-in identity (`disabled` always explicit, no
  password or session material).
- `GET /api/team-members` is the safe work directory: id, display name,
  supported role, and availability only. `GET /api/users` is the
  account-management list; a non-admin reader gets id, name, role, disabled
  and picture for other accounts and only their own record in full.
- `GET /api/tasks` and `GET /api/cards` accept
  `owner=me|team|unassigned|<user-id>`, alone or combined with one existing
  filter. `me` comes from the verified actor, `team` means active members, and
  a concrete reference answers with an honest availability projection even when
  that teammate is disabled or no longer exists.
- Tasks keep `assigneeId` and add a safe `assignee` plus `historyActors`
  projection. Cards persist an optional administrative `ownerId` and add safe
  `owner` and `taskAssignees` projections.
- Ordinary Task execution (waiting, follow-up, response, completion, reopen,
  and general metadata) works on an own, teammate, or unassigned Task, keeps the
  assignee, and records the verified actor. Assignment, deletion, Task/Card
  membership changes outside a Card the operator owns, and direct Card
  administration are admin-only or owner-only and answer `403` with
  `work_admin_forbidden`; unsupported-role team reads answer `403` with
  `team_read_forbidden`.

### Admin-only areas

There are two account categories: `admin` opens everything, every other
account (`operator`) is refused the areas listed in
`src/identity/adminOnlyAreas.ts`. The router asks that module once, right after
it has established the caller, so the browser, the CLI, MCP and API tokens get
the same answer: `403` with
`{ "error": "<Area> is available to admin accounts only", "code": "admin_only_area", "area": "<area>" }`.

| Area | Path prefixes |
| --- | --- |
| `finance` | `/api/finance`, `/api/reconcile`, `/api/tuition`, `/api/vies` |
| `bookkeeping` | `/api/bookkeeping` (inventory and invoices included) |
| `crm` | `/api/sponsor-crm` |
| `sales-campaigns` | `/api/sales-campaigns` |
| `email-queue` | `/api/email-queue` (list, items, review, receipts, forecast, settings, backlog Task, drain, import) |
| `documents` | `/api/document-library`, `/api/contracts` |
| `users` | `/api/users` |

Two requests under those prefixes stay open: `GET /api/users` (reduced as
described above), and the signing page's own contract requests when they carry
a signing token, which the contract routes authorize by that token. Requests
with no workspace user attached (anonymous signer and intake flows, service
credentials) keep the authorization of their own routes.

`/api/files` and `/api/artifacts` stay open because Tasks and Cards keep their
proofs there, so they are closed per record by the same module:
`adminOnlyAreaForFile` puts document-library files in `documents` and
`adminOnlyAreasForArtifacts` puts documents imported from email (invoices,
receipts, statements, replacement invoice documents) in `bookkeeping`, unless
the document came through an email route that is not an invoice route. A
non-admin account never sees these records in a listing and gets the same
`403 admin_only_area` for reading, downloading, changing or attaching one.

The email queue is closed because the outbox holds sponsor outreach: message
bodies, recipients, CRM record ids and snippets of replies. Only the HTTP
surface is closed. Features that queue mail as part of their own work write to
the queue in process and never pass the gate: an approved Content queue email
(`promotion/autoDispatch.ts`) is queued when its owner approves it and by the
scheduled reconcile, and the sender worker and cron drain the queue with no
account attached. Its neighbours hold no outbox data and stay open:
`/api/email-templates/send` (a direct template send for a Task),
`/api/text-templates` and `/api/queue` (the ad-hoc intake queue). The backlog
Task the queue keeps for the operations account is an ordinary Task with counts
only. `resolveAttachments` takes the acting account and refuses a file in an
admin-only area with `403 attachment_forbidden` before reading anything back,
so no caller can use an email to learn a closed file's name, size or hash.

## Docs

- [Imported source product specification](docs/specs.md)

Unattended callers authenticate with shared-issuer credentials: human JWTs
resolve to the workspace user by verified email, and deployment-managed
services authenticate as client_credentials principals scoped by the issuer's
service-client catalog (see `backend/src/auth/sharedIssuer.ts`).
