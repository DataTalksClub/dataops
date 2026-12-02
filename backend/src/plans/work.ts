import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { listAllCards } from "../db/cards";
import { listPodcastEpisodes } from "../db/podcastEpisodes";
import { listTasksByCard, listTasksByStatus } from "../db/tasks";
import { addDays, berlinToday, occasionSubject, type UnitStatus } from "../promotion/model";
import { buildPlan, DEFAULT_FUTURE_DAYS, DEFAULT_PAST_DAYS } from "../promotion/plan";
import { loadPromotion } from "../promotion/store";
import type { Card, Task, TaskStatus } from "../types";
import type { Plan } from "./model";

/**
 * A plan's linked work. A plan owns no work list; work links to it:
 * - Cards whose `planId` is the plan;
 * - campaigns: standalone and podcast campaigns whose occasion record has the
 *   plan's `planId`, and Card-backed campaigns whose Card has it;
 * - ad-hoc Tasks whose subject is `{ type: 'plan', id }`.
 */

export interface PlanWorkCard {
  id: string;
  title: string;
  templateId: string;
  anchorDate: string | null;
  /** The Card's current open Task, "done" when the Card is complete, else null. */
  stage: string | null;
}
export interface PlanWorkCampaign {
  key: string;
  title: string;
  date: string | null;
  counts: Record<UnitStatus, number>;
}
export interface PlanWorkTask {
  id: string;
  description: string;
  status: TaskStatus;
  date: string;
  assigneeId: string | null;
}
export interface PlanWork {
  cards: PlanWorkCard[];
  campaigns: PlanWorkCampaign[];
  tasks: PlanWorkTask[];
}
export interface PlanWorkSummary {
  cards: number;
  campaigns: number;
  posts: number;
  openTasks: number;
}

const OPEN: TaskStatus[] = ["todo", "waiting"];
const ALL: TaskStatus[] = ["todo", "waiting", "done", "skipped"];
const isOpen = (status: string) => (OPEN as string[]).includes(status);

/** The plan a record links to, or undefined. Records gain `planId` as links are added. */
const planOf = (record: object): unknown => (record as { planId?: unknown }).planId;
const day = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 10) : null);

/** Open Tasks first, earliest date first; then closed Tasks, latest first. */
export function orderTasks<T extends Pick<Task, "id" | "status" | "date">>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => {
    const open = Number(isOpen(b.status)) - Number(isOpen(a.status));
    if (open) return open;
    const byDate = isOpen(a.status)
      ? String(a.date).localeCompare(String(b.date))
      : String(b.date).localeCompare(String(a.date));
    return byDate || a.id.localeCompare(b.id);
  });
}

/** Load the work linked to any of `plans`, grouped by plan id. */
async function loadLinkedWork(c: DynamoDBDocumentClient, plans: Plan[], statuses: TaskStatus[]) {
  const ids = new Set(plans.map((p) => p.id));
  const [cards, records, tasks] = await Promise.all([
    listAllCards(c),
    loadPromotion(c),
    Promise.all(statuses.map((s) => listTasksByStatus(c, s))).then((lists) => lists.flat()),
  ]);
  const group = <T>() => new Map<string, T[]>([...ids].map((id) => [id, []]));
  const cardsByPlan = group<Card>();
  const keysByPlan = group<string>();
  const tasksByPlan = group<Task>();
  const dates: string[] = [];
  const podcastKeys: string[] = [];

  for (const card of cards) {
    const planId = planOf(card);
    if (typeof planId !== "string" || !ids.has(planId)) continue;
    cardsByPlan.get(planId)!.push(card);
    keysByPlan.get(planId)!.push(`card:${card.id}`);
    if (day(card.anchorDate)) dates.push(day(card.anchorDate)!);
  }
  for (const record of records.occasions) {
    const planId = planOf(record);
    const subject = occasionSubject(record.key);
    // A Card-backed campaign takes its Card's plan, never its own.
    if (typeof planId !== "string" || !ids.has(planId) || subject.type === "card") continue;
    keysByPlan.get(planId)!.push(record.key);
    if (day(record.date)) dates.push(day(record.date)!);
    if (subject.type === "podcast-episode") podcastKeys.push(subject.id);
  }
  for (const task of tasks) {
    if (task.subject?.type === "plan" && ids.has(task.subject.id)) tasksByPlan.get(task.subject.id)!.push(task);
  }

  // Campaigns come from the Promotion plan view over a window that covers
  // every linked campaign's date and the plans' horizons.
  const campaignByKey = new Map<string, PlanWorkCampaign>();
  if ([...keysByPlan.values()].some((keys) => keys.length)) {
    if (podcastKeys.length) {
      const wanted = new Set(podcastKeys);
      for (const episode of await listPodcastEpisodes(c)) {
        if (wanted.has(episode.id) && day(episode.recordingDate)) dates.push(day(episode.recordingDate)!);
      }
    }
    const today = berlinToday();
    for (const p of plans) for (const d of [p.startDate, p.endDate]) if (day(d)) dates.push(day(d)!);
    dates.push(addDays(today, -DEFAULT_PAST_DAYS), addDays(today, DEFAULT_FUTURE_DAYS));
    dates.sort();
    const view = await buildPlan(c, { from: dates[0], to: dates.at(-1)!, today, records });
    for (const o of view.occasions) campaignByKey.set(o.key, { key: o.key, title: o.title, date: o.date, counts: o.counts });
  }
  const campaignsOf = (planId: string) =>
    keysByPlan
      .get(planId)!
      .map((key) => campaignByKey.get(key))
      .filter((o): o is PlanWorkCampaign => !!o)
      .sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")) || a.title.localeCompare(b.title));

  return { cardsByPlan, tasksByPlan, campaignsOf };
}

/** GET /api/plans/:id/work */
export async function planWork(c: DynamoDBDocumentClient, plan: Plan): Promise<PlanWork> {
  const { cardsByPlan, tasksByPlan, campaignsOf } = await loadLinkedWork(c, [plan], ALL);
  const cards = await Promise.all(
    cardsByPlan.get(plan.id)!.map(async (card): Promise<PlanWorkCard> => {
      const open = orderTasks((await listTasksByCard(c, card.id)).filter((t) => isOpen(t.status)));
      return {
        id: card.id,
        title: card.title || "",
        templateId: card.templateId,
        anchorDate: day(card.anchorDate),
        stage: open[0]?.description || (card.stage === "done" ? "done" : null),
      };
    }),
  );
  cards.sort((a, b) => String(a.anchorDate || "9999").localeCompare(String(b.anchorDate || "9999")) || a.id.localeCompare(b.id));
  return {
    cards,
    campaigns: campaignsOf(plan.id),
    tasks: orderTasks(tasksByPlan.get(plan.id)!).map((t) => ({
      id: t.id,
      description: t.description,
      status: t.status,
      date: t.date,
      assigneeId: t.assigneeId || null,
    })),
  };
}

/** Posts that are going out or went out: every unit but rejected ones. */
const postCount = (counts: Record<UnitStatus, number>) =>
  Object.entries(counts).reduce((n, [status, v]) => n + (status === "rejected" ? 0 : v), 0);

/** Work counts for the Plans list, read in one pass for every plan. */
export async function planWorkSummaries(c: DynamoDBDocumentClient, plans: Plan[]) {
  const summaries = new Map<string, PlanWorkSummary>();
  if (!plans.length) return summaries;
  const { cardsByPlan, tasksByPlan, campaignsOf } = await loadLinkedWork(c, plans, OPEN);
  for (const p of plans) {
    const campaigns = campaignsOf(p.id);
    summaries.set(p.id, {
      cards: cardsByPlan.get(p.id)!.length,
      campaigns: campaigns.length,
      posts: campaigns.reduce((n, o) => n + postCount(o.counts), 0),
      openTasks: tasksByPlan.get(p.id)!.length,
    });
  }
  return summaries;
}
