import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  accountantReportRows,
  formatAccountantCsv,
  formatAccountantHtml,
  formatAccountantTsv,
  unconvertedAccountantReportRows,
} from "../finance/accountantReport";
import { prepareAccountantReport, MonthGateError } from "../reconcile/monthService";
import type { LambdaEvent, LambdaResponse } from "../types";
import { monthNotReadyResponse } from "./bookkeepingReview";
import { json } from "./bookkeepingShared";

export { accountantReportRows, formatAccountantCsv, formatAccountantTsv, formatAccountantHtml };

/**
 * The native accountant CSV/TSV/HTML formatter, also available to the generic
 * `dataops api` CLI. CSV cells and ordering are shared with the reconciliation package.
 */
export async function handleBookkeepingAccountantReportRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (path !== "/api/bookkeeping/reports/accountant" || method !== "GET") return null;
  const period = String(event.queryStringParameters?.period || "");
  const format = String(event.queryStringParameters?.format || "csv");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))
    return json(400, { error: "Select a report month: period must be YYYY-MM" });
  if (format !== "csv" && format !== "tsv" && format !== "html")
    return json(400, { error: "Invalid format" });

  let prepared: Awaited<ReturnType<typeof prepareAccountantReport>>;
  try { prepared = await prepareAccountantReport(client, period); }
  catch (error) {
    const notReady = monthNotReadyResponse(error);
    if (notReady) return notReady;
    if (error instanceof MonthGateError) return json(409, { reportPeriod: period, error: error.message, blockers: error.blockers });
    throw error;
  }
  const { rows, included } = prepared;
  const unconverted = unconvertedAccountantReportRows(included);
  if (unconverted.length) {
    return json(409, {
      reportPeriod: period,
      error: `${unconverted.length} transaction(s) have no EUR value; convert them before preparing the package`,
      unconvertedTransactionIds: unconverted.map((entry) => String(entry.id || "")),
    });
  }
  return json(200, {
    reportPeriod: period,
    format,
    count: included.length,
    excludedCount: rows.length - included.length,
    content: format === "html" ? formatAccountantHtml(included)
      : format === "csv" ? formatAccountantCsv(included) : formatAccountantTsv(included),
  });
}
