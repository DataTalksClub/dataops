# Usage telemetry

Usage telemetry answers one question: which features and views does anyone
still use, who uses them, and when were they last used? Its job is to show
what can be dropped. It needs no new infrastructure.

## What is recorded

**Every API request** writes one CloudWatch embedded-metric (EMF) line to the
backend function log (`backend/src/apiRequestTelemetry.ts`, written from
`withApiRequestTelemetry` in `backend/src/handler.ts`):

| Field | Meaning |
| --- | --- |
| `Event` | `api_request` |
| `Feature` | The first path segment after `/api/` (`tasks`, `promotion`, `podcast-episodes`, ...), looked up in the closed table `backend/src/usageCatalog.json`. `sponsor-crm`, `bookkeeping` and `finance` also have named sub-areas (`sponsor-crm/deals`). `/api/v1/...` machine intake has its own names. Non-API paths map to `docs`, `search`, `knowledge`, `content`, `sign-in` or `frontend` (the shell and its assets). Any `/api/*` path missing from the table is `other`. |
| `Actor` | The credential channel that authenticated the request. Never a user id or email. |
| `Method`, `StatusClass`, `RequestDurationMs`, `ErrorClass`, `RequestId`, `ColdStart` | Operational fields, as before. |

The actor values:

| Actor | Credential |
| --- | --- |
| `browser` | Portal session cookie (the web app) |
| `portal-proxy` | Trusted `x-portal-secret` identity header |
| `cli` | Shared-issuer human JWT minted for this API (the `dataops` CLI) |
| `mcp` | Shared-issuer human JWT minted for the MCP server |
| `token:<label>` | Admin-issued opaque API token, named by its slugged label. Give agent tokens a label that names the agent (`Mira hub` becomes `token:mira-hub`) and keep personal names out of it. |
| `service:<id>` | Deployment service principal: an issuer client (`service:dataops-automation-service`), the knowledge publisher, or a machine intake secret (`service:email-intake`, `service:lead-intake`, `service:queue-intake`). The intake actors name the channel the caller used, even when its secret is later refused. |
| `anonymous` | Nothing authenticated |

**Every workspace route render** in the web app sends
`navigator.sendBeacon('/api/telemetry/view', {view, route})`
(`frontend/src/core/view-telemetry.js`, called from `commitWorkspaceRoute` in
`frontend/src/shell/navigation.js`). Both values come straight from
`WORKSPACE_ROUTE_DEFINITIONS`, so renamed or new routes report themselves. The
route is the pattern (`/sponsors/deals/:dealId`), never the concrete path. Only
route changes count. Re-renders and dialog or filter changes on the same route
do not, and a page load sends at most 200 reports. The backend route
(`backend/src/routes/usageTelemetry.ts`) accepts signed-in callers only, at
most 120 reports per identity per minute per Lambda instance. It checks the
shape of both values (a lowercase view id, and literal segments plus `:param`
placeholders), then writes one `view_opened` EMF line with `View`, `Route` and
`Actor`. Nothing is stored in DynamoDB.

## Server time of one request

Every API response carries a `Server-Timing` header, visible in the browser's
network panel (Timing tab) and with `curl -i`:

```
server-timing: total;dur=1249.5, db;dur=2430.4;desc="28 calls", auth;dur=11.9,
  db-bookkeeping;dur=1290.4;desc="5 calls", read;dur=754.7, pair;dur=221.7, view;dur=138.3
```

`total` is the handler's time; the rest of what the client waited is transport.
`db` sums every DynamoDB call and `db-<table>` those of one table; calls made in
parallel add up, so `db` can exceed `total`. `auth` is the time until the
request was authenticated and authorized. A route adds its own phases with
`timed` / `timedSync` from `backend/src/requestTiming.ts` (the reconciliation
snapshot reports `read`, `intake`, `derive`, `pair`, `view`; the finance summary
`rates` and `summarize`; an ECB fetch `ecb`). The header holds durations and
call counts only.

## Where it lands

- Log group: `/dataops/dataops-v1/conversational/backend` (the backend
  function's `LoggingConfig` in `infra/template.full.yaml`), retained for 30
  days.
- Metrics: namespace `DataOps/PortalAPI`. `RequestCount`, `RequestDurationMs`
  and `HandledApiFailures` have only the `StatusClass` dimension. `ViewOpened`
  has no dimensions. CloudWatch keeps metrics for 15 months at reduced
  resolution.
- `Feature`, `Actor`, `View` and `Route` are log properties, not metric
  dimensions. You query them with Logs Insights, so they add no per-metric
  cost. The trade-off is that per-feature history only reaches back as far as
  log retention (30 days). If 30 days is too short, raise `RetentionInDays` on
  `ConversationalBackendLogGroup`.

## Cost

CloudWatch bills each custom metric (each unique combination of dimension
values) at about $0.30 a month, prorated by the hours it receives data.

- Before this change: three metrics × `RouteFamily` (17) × `Method` (8) ×
  `StatusClass` (4). That is hundreds of possible metrics, and nothing read
  them (no alarm or dashboard used the namespace).
- Now: 3 metrics × 4 status classes, plus `ViewOpened`, makes 13 metrics. That
  is at most about $3.90 a month, and less in practice.
- Log ingestion grows by a few dozen bytes per request and one line per view
  open, which is negligible. Each Logs Insights report costs $0.005 per GB
  scanned, which is cents for 30 days of this log group.

## Running the report

An operator with AWS credentials that allow `logs:StartQuery` and
`logs:GetQueryResults` on the log group runs:

```sh
node scripts/usage-report.mjs --days 30            # tables
node scripts/usage-report.mjs --days 30 --json     # machine-readable
node scripts/usage-report.mjs --profile NAME --region eu-west-1 --log-group /dataops/dataops-v1/conversational/backend
```

It prints two tables, least used first: API features, and frontend views by
route. Each row shows the count, when it was last seen, and a per-actor
breakdown. Every feature in `usageCatalog.json` and every route in the frontend
registry is listed, so a feature that was never used shows as `0 never`. A
`(not in catalog)` row means the code emits a value the catalog does not list.

The same data can be queried ad hoc in the Logs Insights console:

```
filter Event = "api_request"
| stats count(*) as requests, max(@timestamp) as lastSeen by Feature, Actor
| sort requests asc
```

```
filter Event = "view_opened"
| stats count(*) as opens, max(@timestamp) as lastSeen by View, Route, Actor
```

## Keeping it accurate

- When a new `/api/<segment>` family is added, add the segment to `apiFeatures`
  in `backend/src/usageCatalog.json`. Until then its calls report as `other`.
- Views need no upkeep: they come from the frontend route registry.
- `backend/tests/api-request-telemetry.test.ts`,
  `backend/tests/usage-telemetry-*.test.ts`,
  `backend/tests/usage-report.test.ts` and
  `frontend/test/view-telemetry.test.mjs` cover the mapping, the actors, the
  beacon route and the report.
