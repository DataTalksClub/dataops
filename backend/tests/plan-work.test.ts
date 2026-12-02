import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";
import { getClient } from "../src/db/client";
import { TABLE_CARDS, TABLE_MARKETING, TABLE_TASKS, TABLE_TEMPLATES } from "../src/db/tableNames";
import { handlePlanRoutes } from "../src/routes/plans";
import { handleTaskRoutes } from "../src/routes/tasks";
import { addDays, berlinToday } from "../src/promotion/model";
import { orderTasks } from "../src/plans/work";

const today = berlinToday();
const stamp = "2026-01-01T00:00:00.000Z";

describe("GET /api/plans/:id/work", () => {
  let c: DynamoDBDocumentClient;
  before(async () => {
    c = await getClient(await startLocal());
    await createTables(c);
    await c.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: "TEMPLATE#tpl-cohort", SK: "TEMPLATE#tpl-cohort", id: "tpl-cohort", type: "maven-cohort", name: "Cohort", version: 1, taskDefinitions: [] },
    }));
  });
  after(stopLocal);

  async function call(handler: typeof handlePlanRoutes, method: string, path: string, body?: unknown, q: Record<string, string> = {}) {
    const result = await handler(path, method, {
      httpMethod: method, path, headers: { "x-user-id": "test-actor" },
      queryStringParameters: q, body: body === undefined ? null : JSON.stringify(body),
    }, c);
    return { status: result.statusCode, body: JSON.parse(result.body) };
  }
  const plans = (method: string, path: string, body?: unknown) => call(handlePlanRoutes, method, `/api${path}`, body);
  const tasks = (body: unknown) => call(handleTaskRoutes as typeof handlePlanRoutes, "POST", "/api/tasks", body);
  const putCard = (id: string, extra: Record<string, unknown> = {}) => c.send(new PutCommand({
    TableName: TABLE_CARDS,
    Item: {
      PK: `CARD#${id}`, SK: `CARD#${id}`, id, version: 1, title: `Card ${id}`, status: "active", stage: "preparation",
      anchorDate: addDays(today, 20), taskCount: 0, openTaskCount: 0, templateId: "tpl-cohort", templateVersion: 1,
      templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [], createdAt: stamp, updatedAt: stamp, ...extra,
    },
  }));
  const putPromo = (sk: string, item: Record<string, unknown>) => c.send(new PutCommand({
    TableName: TABLE_MARKETING, Item: { PK: "PROMO", SK: sk, version: 1, createdAt: stamp, updatedAt: stamp, updatedBy: "t", ...item },
  }));
  const putUnit = (id: string, occasionKey: string, status: string) => putPromo(`UNIT#${id}`, {
    id, occasionKey, status, channel: "alexey-x", title: id, plannedDate: addDays(today, 5),
    origin: { type: "custom" }, createdBy: "t",
  });

  it("returns empty work for a plan nothing links to, and 404 for an unknown plan", async () => {
    assert.equal((await plans("POST", "/plans", { id: "empty-plan", title: "Empty" })).status, 201);
    await putCard("unlinked");
    await putPromo("OCCASION#standalone:unlinked", { key: "standalone:unlinked", title: "Unlinked launch", date: addDays(today, 3) });
    const work = await plans("GET", "/plans/empty-plan/work");
    assert.equal(work.status, 200, JSON.stringify(work));
    assert.deepEqual(work.body, { cards: [], campaigns: [], tasks: [] });
    assert.equal((await plans("GET", "/plans/no-such-plan/work")).status, 404);
    assert.equal((await plans("GET", "/plans/empty-plan/work/extra")).status, 404);
  });

  it("lists the plan's subject Tasks, open first, with the documented fields only", async () => {
    assert.equal((await plans("POST", "/plans", { id: "blog-plan", title: "Blog" })).status, 201);
    const later = await tasks({ description: "Later", date: "2026-12-20", subject: { type: "plan", id: "blog-plan" } });
    const sooner = await tasks({ description: "Sooner", date: "2026-12-05", subject: { type: "plan", id: "blog-plan" }, assigneeId: "test-actor" });
    assert.equal(later.status, 201, JSON.stringify(later));
    await tasks({ description: "Elsewhere", date: "2026-12-05", subject: { type: "plan", id: "empty-plan" } });
    await tasks({ description: "No subject", date: "2026-12-05" });
    await c.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: { PK: "TASK#done-1", SK: "TASK#done-1", id: "done-1", description: "Finished", date: "2026-11-01", status: "done", subject: { type: "plan", id: "blog-plan" }, version: 1, taskHistory: [], createdAt: stamp, updatedAt: stamp },
    }));
    const work = (await plans("GET", "/plans/blog-plan/work")).body;
    assert.deepEqual(work.tasks.map((t: { description: string }) => t.description), ["Sooner", "Later", "Finished"]);
    assert.deepEqual(Object.keys(work.tasks[0]).sort(), ["assigneeId", "date", "description", "id", "status"]);
    assert.equal(work.tasks[0].id, sooner.body.id);
    assert.equal(work.tasks[1].assigneeId, null);
    assert.equal(work.tasks[2].status, "done");
  });

  it("picks up Cards and campaigns once records carry planId", async () => {
    // Card.planId and campaign planId are added by another phase; rows that
    // carry the field must link with no change here.
    await putCard("cohort-1", { planId: "blog-plan", anchorDate: addDays(today, 12) });
    await putCard("cohort-2", { planId: "blog-plan", anchorDate: addDays(today, 30), stage: "done", status: "archived",
      taskCount: 1, openTaskCount: 0, completedAt: stamp, completedBy: "test-actor", activeStageBeforeCompletion: "after-event" });
    await c.send(new PutCommand({
      TableName: TABLE_TASKS,
      Item: { PK: "TASK#ct-1", SK: "TASK#ct-1", id: "ct-1", cardId: "cohort-1", description: "Write the brief", date: addDays(today, 1), status: "todo", version: 1, taskHistory: [], createdAt: stamp, updatedAt: stamp },
    }));
    await putPromo("OCCASION#standalone:launch", { key: "standalone:launch", title: "Course launch", date: addDays(today, 7), planId: "blog-plan" });
    // A Card-backed campaign takes its Card's plan, not its own record's.
    await putPromo("OCCASION#card:unlinked", { key: "card:unlinked", planId: "blog-plan" });
    await putUnit("u1", "standalone:launch", "draft");
    await putUnit("u2", "standalone:launch", "approved");
    await putUnit("u3", "card:cohort-1", "rejected");

    const work = (await plans("GET", "/plans/blog-plan/work")).body;
    assert.deepEqual(work.cards, [
      { id: "cohort-1", title: "Card cohort-1", templateId: "tpl-cohort", anchorDate: addDays(today, 12), stage: "Write the brief" },
      { id: "cohort-2", title: "Card cohort-2", templateId: "tpl-cohort", anchorDate: addDays(today, 30), stage: "done" },
    ]);
    assert.deepEqual(work.campaigns.map((o: { key: string }) => o.key), ["standalone:launch", "card:cohort-1", "card:cohort-2"]);
    const launch = work.campaigns[0];
    assert.equal(launch.title, "Course launch");
    assert.equal(launch.date, addDays(today, 7));
    assert.equal(launch.counts.draft, 1);
    assert.equal(launch.counts.approved, 1);
    assert.deepEqual(Object.keys(launch).sort(), ["counts", "date", "key", "title"]);

    const list = (await plans("GET", "/plans")).body.items;
    const byId = Object.fromEntries(list.map((p: { id: string; work: unknown }) => [p.id, p.work]));
    assert.deepEqual(byId["blog-plan"], { cards: 2, campaigns: 3, posts: 2, openTasks: 2 });
    assert.deepEqual(byId["empty-plan"], { cards: 0, campaigns: 0, posts: 0, openTasks: 1 });
  });

  it("orders open Tasks by date before closed Tasks, latest closed first", () => {
    const ordered = orderTasks([
      { id: "a", status: "done", date: "2026-11-01" },
      { id: "b", status: "skipped", date: "2026-11-05" },
      { id: "c", status: "waiting", date: "2026-12-09" },
      { id: "d", status: "todo", date: "2026-12-01" },
    ] as never[]);
    assert.deepEqual(ordered.map((t: { id: string }) => t.id), ["d", "c", "b", "a"]);
  });
});
