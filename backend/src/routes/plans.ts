import { randomUUID } from "crypto";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaEvent, LambdaResponse } from "../types";
import { json, parseJsonObjectEventOrEmpty } from "../http";
import { resolveInteractiveActor } from "../identity/actor";
import { RequestError, requireThat, type Dict } from "../metrics/model";
import { seriesSnapshots } from "../metrics/series";
import { validatePlan, validateGoal, type Plan } from "../plans/model";
import * as store from "../plans/store";
import { projectGoal, projectPlan } from "../plans/service";
import { planWork, planWorkSummaries } from "../plans/work";

const planFields = [
  "id",
  "title",
  "objective",
  "status",
  "ownerId",
  "tags",
  "startDate",
  "endDate",
  "sources",
];
const goalFields = [
  "ref",
  "title",
  "metricKey",
  "scope",
  "source",
  "baseline",
  "target",
  "window",
];

export function allowedFields(body: Dict, fields: string[]) {
  const bad = Object.keys(body).find((k) => ![...fields, "version"].includes(k));
  requireThat(!bad, `Unknown field: ${bad}`);
}
function requireVersion(body: Dict, record: Dict) {
  if (body.version !== record.version)
    throw new RequestError("Record changed; reload and retry with version", 409);
}
function found<T>(value: T | null | undefined): T {
  if (!value) throw new RequestError("Not found", 404);
  return value;
}

/** Map plan and metrics errors to responses; anything else propagates. */
export function requestErrorResponse(error: unknown): LambdaResponse {
  if (error instanceof RequestError) return json(error.status, { error: error.message });
  if (
    [
      "ConditionalCheckFailedException",
      "TransactionCanceledException",
    ].includes((error as Error).name)
  )
    return json(409, { error: "Concurrent change; reload and retry" });
  throw error;
}

/**
 * /api/plans: plans, their goals (a goal's series and progress) and the
 * append-only notes log. A plan owns no work list: `GET /api/plans/:id/work`
 * reads the Cards, campaigns and ad-hoc Tasks linked to it (plans/work.ts),
 * and each list item carries its work counts.
 */
export async function handlePlanRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  c: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  const auth = await resolveInteractiveActor(c, event, method === "GET" ? "work-read" : "work-write");
  if (!auth.ok) return auth.response;
  const actor = auth.actor;
  const q = event.queryStringParameters || {};
  const [id, action, ref, extra] = path
    .replace(/^\/api\/plans\/?/, "")
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  if (extra !== undefined) return json(404, { error: "Not found" });
  try {
    const b = method === "GET" ? {} : parseJsonObjectEventOrEmpty(event);
    requireThat(b, "Invalid JSON");
    if (!id && method === "GET") {
      const plans = (await store.listPlans(c)).filter(
        (p) => (!q.status || p.status === q.status) && (!q.tag || p.tags.includes(q.tag)),
      );
      const [items, work] = await Promise.all([
        Promise.all(plans.map((p) => projectPlan(c, p))),
        planWorkSummaries(c, plans),
      ]);
      return json(200, { items: items.map((p) => ({ ...p, work: work.get(p.id) })) });
    }
    if (!id && method === "POST") {
      allowedFields(b, planFields);
      requireThat(b.version === undefined, "version is system-owned on creation");
      const plan = {
        ...store.newRecord(),
        status: "draft",
        ownerId: actor.id,
        tags: [],
        goals: [],
        notesLog: [],
        ...b,
      } as unknown as Plan;
      validatePlan(plan);
      return json(201, await store.createPlan(c, plan));
    }
    if (!id) return json(405, { error: "Method not allowed" });
    const p = found(await store.getPlan(c, id));
    if (!action && method === "GET") return json(200, await projectPlan(c, p));
    if (action === "work" && !ref && method === "GET") return json(200, await planWork(c, p));
    if (!action && method === "PATCH") {
      allowedFields(b, planFields.filter((k) => k !== "id"));
      requireVersion(b, p);
      const { version: _, ...changes } = b;
      validatePlan({ ...p, ...changes });
      return json(200, await store.savePlan(c, p, changes));
    }
    if (action === "notes" && !ref && method === "POST") {
      allowedFields(b, ["text", "ref"]);
      requireVersion(b, p);
      requireThat(
        typeof b.text === "string" && !!b.text.trim() && b.text.length <= 4000,
        "Invalid note text",
      );
      return json(
        200,
        await store.savePlan(c, p, {
          notesLog: [
            ...p.notesLog,
            {
              id: randomUUID(),
              text: b.text,
              ...(b.ref ? { ref: b.ref } : {}),
              authorId: actor.id,
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      );
    }
    if (action === "goals") {
      if (ref && method === "GET") {
        const goal = found(p.goals.find((g) => g.ref === ref));
        const view = await projectGoal(c, goal);
        if (q.from || q.to) view.snapshots = await seriesSnapshots(c, goal, q.from, q.to);
        return json(200, { ...view, version: p.version, planId: p.id });
      }
      requireVersion(b, p);
      let goals = [...p.goals];
      if (!ref && method === "POST") {
        allowedFields(b, goalFields);
        const { version: _, ...goal } = b;
        validateGoal(goal as any);
        requireThat(!goals.some((g) => g.ref === goal.ref), "Goal ref already exists");
        goals.push(goal as any);
      } else if (ref) {
        const existing = found(goals.find((g) => g.ref === ref));
        if (method === "DELETE") {
          goals = goals.filter((g) => g.ref !== ref);
        } else if (method === "PATCH") {
          allowedFields(b, goalFields.filter((k) => k !== "ref"));
          const { version: _, ...changes } = b;
          const next = { ...existing, ...changes };
          validateGoal(next);
          goals = goals.map((g) => (g.ref === ref ? next : g));
        } else return json(405, { error: "Method not allowed" });
      } else return json(405, { error: "Method not allowed" });
      validatePlan({ ...p, goals });
      const next = await store.savePlan(c, p, { goals });
      return json(method === "POST" ? 201 : 200, next);
    }
    return json(404, { error: "Not found" });
  } catch (error) {
    return requestErrorResponse(error);
  }
}
