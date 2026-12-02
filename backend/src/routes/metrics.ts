import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaEvent, LambdaResponse } from "../types";
import { json, parseJsonObjectEventOrEmpty } from "../http";
import { resolveInteractiveActor } from "../identity/actor";
import { metric, requireThat, validSeries, vocabulary } from "../metrics/model";
import { seriesSnapshots } from "../metrics/series";
import { listSnapshots, pushSnapshots, seriesKey } from "../metrics/store";
import { listPlans } from "../plans/store";
import { buildOverview } from "../metrics/overview";
import { requestErrorResponse } from "./plans";

/**
 * /api/metrics: the vocabulary, snapshot pushes (one or an atomic batch of up
 * to 40) and series reads. `dataops` series are derived on read.
 *
 *   GET  /api/metrics/vocabulary
 *   GET  /api/metrics/overview[?weeks=26]   every adopted metric, see metrics/overview.ts
 *   GET  /api/metrics[?metricKey&scope&source&metricVersion&from&to]
 *   POST /api/metrics          one snapshot (+ replace, dryRun)
 *   POST /api/metrics/batch    { snapshots: [...], replace, dryRun }
 */
export async function handleMetricsRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  c: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  const auth = await resolveInteractiveActor(c, event, method === "GET" ? "work-read" : "work-write");
  if (!auth.ok) return auth.response;
  const q = event.queryStringParameters || {};
  const parts = path.replace(/^\/api\/metrics\/?/, "").split("/").filter(Boolean);
  const [id] = parts;
  if (parts.length > 1) return json(404, { error: "Not found" });
  try {
    if (id === "vocabulary" && method === "GET") return json(200, vocabulary);
    if (id === "overview" && method === "GET") {
      const weeks = q.weeks === undefined ? 26 : Number(q.weeks);
      requireThat(Number.isInteger(weeks) && weeks >= 1 && weeks <= 104, "weeks must be an integer from 1 to 104");
      return json(200, await buildOverview(c, { weeks }));
    }
    if (method === "POST" && (!id || id === "batch")) {
      const b = parseJsonObjectEventOrEmpty(event);
      requireThat(b, "Invalid JSON");
      const input =
        id === "batch"
          ? b.snapshots
          : [Object.fromEntries(Object.entries(b).filter(([k]) => !["replace", "dryRun"].includes(k)))];
      return json(
        200,
        await pushSnapshots(c, input, { replace: b.replace === true, dryRun: b.dryRun === true }, auth.actor.id),
      );
    }
    if (method === "GET" && !id) {
      if (q.metricKey && q.scope && q.source) {
        const series = {
          metricKey: q.metricKey,
          scope: q.scope,
          source: q.source,
          ...(q.metricVersion ? { metricVersion: q.metricVersion } : {}),
        };
        validSeries(series);
        return json(200, { items: await seriesSnapshots(c, series, q.from, q.to) });
      }
      // Discover series through the latest-value registry, never a table scan.
      const known = await listSnapshots(c);
      const derived = (await listPlans(c)).flatMap((p) => p.goals.filter((g) => g.source === "dataops"));
      const series = new Map(
        [...known, ...derived]
          .filter(
            (s) =>
              metric(s.metricKey) &&
              (!q.metricKey || s.metricKey === q.metricKey) &&
              (!q.scope || s.scope === q.scope) &&
              (!q.source || s.source === q.source),
          )
          .map((s) => [seriesKey(s), s]),
      );
      const items = (
        await Promise.all([...series.values()].map((s) => seriesSnapshots(c, s, q.from, q.to)))
      ).flat();
      return json(200, { items });
    }
    return json(404, { error: "Not found" });
  } catch (error) {
    return requestErrorResponse(error);
  }
}
