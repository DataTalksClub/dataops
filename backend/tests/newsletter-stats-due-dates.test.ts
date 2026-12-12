/**
 * Sponsor stats follow the sponsored social posts, Relay delivered is stored
 * separately from sent, and the report send stamps the deliverable.
 *
 * - Recording a slot's live post link before its impressions pushes the
 *   slot's open channel collect task and send-performance task to
 *   post date + 7 days (later only; done tasks and collection writes stay).
 * - `delivered` is a first-class issue stat beside `sent`.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/handler";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";
import { getClient } from "../src/db/client";
import { createTemplate } from "../src/db/templates";
import { getTask, listTasksByCard, updateTask } from "../src/db/tasks";
import { berlinDate } from "../src/sponsorFinance/core";
import { dateFromTemplateOffset } from "../src/templates/cardTemplateProjection";

const invoke = (
  method: string,
  pathName: string,
  body?: unknown,
  query: Record<string, string> = {},
) =>
  handler(
    {
      httpMethod: method,
      path: pathName,
      headers: {},
      queryStringParameters: query,
      body: body === undefined ? null : JSON.stringify(body),
    },
    {},
  );
const data = (response: any) => JSON.parse(response.body);
const daysAgo = (days: number) => {
  const date = new Date(Date.parse(`${berlinDate(new Date())}T00:00:00Z`));
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

describe("sponsor stats due dates and delivered metric", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    const collect = (refId: string) => ({ refId, description: refId, offsetDays: 7 });
    await createTemplate(client, {
      name: "Newsletter",
      type: "newsletter",
      cardTitle: "{date} · #{issue} · {sponsors}",
      taskDefinitions: [
        { refId: "write-issue", description: "Write the issue", offsetDays: -3 },
        { refId: "schedule-email-newsletter", description: "Schedule the send", offsetDays: 0 },
        collect("collect-mailchimp-stats"),
        collect("collect-x-stats"),
        collect("collect-linkedin-stats"),
        { refId: "send-performance-to-sponsor", description: "Send the performance to the sponsor", offsetDays: 7, optionalGroup: "primary-slot" },
      ],
    });
  });
  after(stopLocal);

  const createBooked = async (publicationDate: string) => {
    const response = await invoke("POST", "/api/newsletter-issues", {
      kind: "weekly",
      publicationDate,
      issueNumber: 300 + Math.floor(Math.random() * 500),
      slots: { primary: { sponsor: "Synthetic Sponsor" }, secondary: {} },
    });
    assert.equal(response.statusCode, 201, response.body);
    const created = data(response);
    if (created.cardId) return created;
    // A past issue gets no Card on its own; create it as the daily run would
    // have while the send was still ahead.
    const carded = await invoke("POST", `/api/newsletter-issues/${created.id}/card`, { version: created.version });
    assert.equal(carded.statusCode, 201, carded.body);
    const issue = data(carded);
    assert.ok(issue.cardId);
    return issue;
  };
  const tasksByRef = async (cardId: string) => {
    const tasks = await listTasksByCard(client, cardId);
    return new Map(tasks.map((task) => [task.templateTaskRef, task]));
  };
  const putSlots = async (issue: any, slots: any) => {
    const response = await invoke("PUT", `/api/newsletter-issues/${issue.id}`, { version: issue.version, slots });
    assert.equal(response.statusCode, 200, response.body);
    return data(response);
  };

  it("pushes the LinkedIn collect and send tasks when the live post link lands after send+7", async () => {
    const issue = await createBooked(daysAgo(30));
    const before = await tasksByRef(issue.cardId);
    const sendDue = before.get("send-performance-to-sponsor")!.date;
    assert.ok(sendDue < berlinDate(new Date()), "the send task starts out overdue");

    const updated = await putSlots(issue, {
      primary: { sponsor: "Synthetic Sponsor", stats: { linkedinPostUrl: "https://www.linkedin.com/posts/synthetic-1" } },
      secondary: {},
    });
    const postDate = berlinDate(new Date());
    const dueDate = dateFromTemplateOffset(postDate, 7);
    assert.deepEqual(updated.statsReschedule, { postDate, dueDate, moved: 2 });

    const after = await tasksByRef(issue.cardId);
    assert.equal(after.get("collect-linkedin-stats")!.date, dueDate);
    assert.equal(after.get("send-performance-to-sponsor")!.date, dueDate);
    assert.equal(after.get("collect-x-stats")!.date, before.get("collect-x-stats")!.date);
    assert.equal(after.get("collect-mailchimp-stats")!.date, before.get("collect-mailchimp-stats")!.date);
  });

  it("leaves done tasks alone and never moves a task earlier", async () => {
    const issue = await createBooked(daysAgo(30));
    const refs = await tasksByRef(issue.cardId);
    const collect = refs.get("collect-linkedin-stats")!;
    await updateTask(client, collect.id, {
      expectedVersion: collect.version,
      currentTask: collect,
      actorId: "test",
      patch: { status: "done", completedAt: new Date().toISOString(), completedBy: "test" },
    });
    const collectDate = (await getTask(client, collect.id))!.date;

    const updated = await putSlots(issue, {
      primary: { sponsor: "Synthetic Sponsor", stats: { linkedinPostUrl: "https://www.linkedin.com/posts/synthetic-2" } },
      secondary: {},
    });
    assert.equal(updated.statsReschedule.moved, 1);
    const after = await tasksByRef(issue.cardId);
    assert.equal(after.get("collect-linkedin-stats")!.status, "done");
    assert.equal(after.get("collect-linkedin-stats")!.date, collectDate);
    assert.equal(after.get("send-performance-to-sponsor")!.date, updated.statsReschedule.dueDate);

    // The second channel lands later: the send task is already past the new
    // target, so only the X collect moves.
    const second = await putSlots(updated, {
      primary: {
        sponsor: "Synthetic Sponsor",
        stats: { linkedinPostUrl: "https://www.linkedin.com/posts/synthetic-2", xPostUrl: "https://x.com/synthetic/2" },
      },
      secondary: {},
    });
    assert.equal(second.statsReschedule.moved, 1);
    const latest = await tasksByRef(issue.cardId);
    assert.equal(latest.get("collect-x-stats")!.date, second.statsReschedule.dueDate);
    assert.equal(latest.get("send-performance-to-sponsor")!.date, updated.statsReschedule.dueDate);
  });

  it("does not move anything for the collection write or an on-time post", async () => {
    const late = await createBooked(daysAgo(30));
    const collected = await putSlots(late, {
      primary: {
        sponsor: "Synthetic Sponsor",
        stats: {
          linkedinPostUrl: "https://www.linkedin.com/posts/synthetic-3",
          linkedinImpressions: 8080,
          xPostUrl: "https://x.com/synthetic/3",
          xImpressions: 2916,
        },
      },
      secondary: {},
    });
    assert.equal(collected.statsReschedule, null);
    assert.equal(collected.metricsTask, "closed");

    const onTime = await createBooked(berlinDate(new Date()));
    const onTimeUpdated = await putSlots(onTime, {
      primary: { sponsor: "Synthetic Sponsor", stats: { linkedinPostUrl: "https://www.linkedin.com/posts/synthetic-4" } },
      secondary: {},
    });
    assert.equal(onTimeUpdated.statsReschedule, null);
  });

  it("stores Relay delivered separately from sent and rejects bad values", async () => {
    const issue = await createBooked(daysAgo(30));
    const updated = await putSlots(issue, {
      ...(issue.slots || {}),
    });
    assert.equal(updated.statsReschedule, null);
    const withStats = data(await invoke("PUT", `/api/newsletter-issues/${updated.id}`, {
      version: updated.version,
      stats: { sent: 131002, delivered: 130936, opens: 34886 },
    }));
    assert.equal(withStats.stats.sent, 131002);
    assert.equal(withStats.stats.delivered, 130936);
    assert.equal(withStats.stats.opens, 34886);

    for (const bad of [{ delivered: -1 }, { delivered: "many" }, { delivered: 1.5 }]) {
      const response = await invoke("PUT", `/api/newsletter-issues/${withStats.id}`, {
        version: withStats.version,
        stats: { ...withStats.stats, ...bad },
      });
      assert.equal(response.statusCode, 400, `${JSON.stringify(bad)} -> ${response.body}`);
    }
  });
});
