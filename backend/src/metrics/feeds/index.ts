import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { scanAcademySignups } from "../../academyLeads/service";
import { listCrmRecords } from "../../db/sponsorCrm";
import { listNewsletterIssues } from "../../db/newsletterIssues";
import type { Snapshot } from "../model";
import { academySignups } from "./academySignups";
import { academyVisits } from "./academyVisits";
import { newsletterClicks } from "./newsletterClicks";
import { sponsorInquiries } from "./sponsorInquiries";
import type { DerivedRange } from "./weeks";

/**
 * Derived series: `source: "dataops"` metrics computed on read from existing
 * DataOps records, registered by metric key as `(client, range) => Snapshot[]`.
 */

export type { DerivedRange };
export type DerivedSeries = (
  c: DynamoDBDocumentClient,
  range: DerivedRange,
) => Promise<Snapshot[]>;
type Raw = Record<string, unknown>;

/** The records derived series read. Tests pass fakes. */
export interface FeedSources {
  academyPageviews(): Promise<Raw[]>;
  academyLeads(): Promise<Raw[]>;
  deals(c: DynamoDBDocumentClient): Promise<Raw[]>;
  newsletterIssues(c: DynamoDBDocumentClient, from: string, to: string): Promise<any[]>;
}

export const defaultSources: FeedSources = {
  academyPageviews: () => scanAcademySignups({ prefix: "PV#" }),
  academyLeads: () => scanAcademySignups(),
  deals: (c) => listCrmRecords(c, "deal"),
  newsletterIssues: (c, from, to) => listNewsletterIssues(c, from, to),
};

/** Sources that read each table once per request (the overview reads several series). */
export function memoizedSources(sources: FeedSources = defaultSources): FeedSources {
  const memo = new Map<string, Promise<any>>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!memo.has(key)) memo.set(key, load());
    return memo.get(key)!;
  };
  return {
    academyPageviews: () => once("pv", sources.academyPageviews),
    academyLeads: () => once("leads", sources.academyLeads),
    deals: (c) => once("deals", () => sources.deals(c)),
    newsletterIssues: (c, from, to) =>
      once(`issues:${from}:${to}`, () => sources.newsletterIssues(c, from, to)),
  };
}

export type DerivedRegistry = Record<string, DerivedSeries>;

export function derivedSeries(sources: FeedSources = defaultSources): DerivedRegistry {
  return {
    academy_visits: academyVisits(sources),
    academy_signups: academySignups(sources),
    newsletter_clicks: newsletterClicks(sources),
    sponsor_inquiries: sponsorInquiries(sources),
  };
}

export const DERIVED = derivedSeries();
