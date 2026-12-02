import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { seriesSnapshots } from "../metrics/series";
import { goalProgress, type Goal, type Plan } from "./model";

/** A goal with its series and progress against baseline and target. */
export async function projectGoal(c: DynamoDBDocumentClient, g: Goal, now?: Date) {
  const snapshots = await seriesSnapshots(c, g);
  return { ...g, ...goalProgress(g, snapshots, now), snapshots };
}

export async function projectPlan(c: DynamoDBDocumentClient, p: Plan) {
  return {
    ...p,
    goals: await Promise.all(p.goals.map((g) => projectGoal(c, g))),
  };
}
