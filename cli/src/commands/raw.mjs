import { UsageError } from "../errors.mjs";
import { jsonData, positional } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Call any portal API route directly (escape hatch)";

export const help = `dataops api - call any route the web app uses, with your credential

Usage
  dataops api <GET|POST|PUT|PATCH|DELETE> <route> [--data '{...}'|@file.json|-] [--query k=v ...] [--header "Name: Value" ...]

Routes are the web app's: /api/... (work, finance, CRM, calendar), /docs, /search,
/knowledge/... (knowledge base). The response is printed as JSON. Prefer a dedicated
command when one exists; this covers views without one (bookkeeping, operating model).

Examples
  dataops api GET /api/operating-model
  dataops api GET /api/bookkeeping/transactions --query month=2026-10
  dataops api POST /api/sponsor-crm/deals/<id>/finance/issue --header "Idempotency-Key: <key>" --data @issue.json
`;

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function queryPairs(value) {
  if (value === undefined) return undefined;
  const pairs = Array.isArray(value) ? value : [value];
  const query = {};
  for (const pair of pairs) {
    const text = String(pair);
    const at = text.indexOf("=");
    if (at < 1) throw new UsageError(`--query takes key=value, got "${text}".`);
    query[text.slice(0, at)] = text.slice(at + 1);
  }
  return query;
}

function headerPairs(value) {
  if (value === undefined) return undefined;
  const pairs = Array.isArray(value) ? value : [value];
  const headers = {};
  for (const pair of pairs) {
    if (pair === true) throw new UsageError('--header takes "Name: Value".');
    const text = String(pair);
    const at = text.indexOf(":");
    const name = at > 0 ? text.slice(0, at).trim() : "";
    const val = at > 0 ? text.slice(at + 1).trim() : "";
    if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(val)) {
      throw new UsageError(`--header takes "Name: Value", got "${text}".`);
    }
    headers[name] = val;
  }
  return headers;
}

export async function call(args, io) {
  const usage = 'dataops api <METHOD> <route> [--data JSON] [--query k=v] [--header "Name: Value"]';
  const method = positional(args, 0, usage).toUpperCase();
  const route = positional(args, 1, usage);
  if (!METHODS.has(method)) throw new UsageError(`Unknown method ${method}. ${usage}`);
  if (!route.startsWith("/")) throw new UsageError("The route must start with /, e.g. /api/tasks.");
  const body = jsonData(args, { required: false });
  if (method === "GET" && body) throw new UsageError("GET takes --query, not --data.");
  const result = await apiFor(args).request(method, route, body ?? (method === "GET" ? undefined : {}), {
    query: queryPairs(args.query),
    headers: headerPairs(args.header),
  });
  if (!args.json) io.print(JSON.stringify(result ?? null, null, 2));
  return result;
}
