#!/usr/bin/env node
// Usage report: which DataOps features and views are used, by whom, and when
// last. Runs CloudWatch Logs Insights over the backend log group with the
// operator's AWS credentials (the app itself has no CloudWatch read access).
//
//   node scripts/usage-report.mjs [--days 30] [--profile NAME] [--region eu-west-1]
//                                 [--log-group /dataops/dataops-v1/conversational/backend] [--json]
//
// Rows are sorted least-used first, and every feature in the catalog and every
// route in the frontend registry is listed, so never-used ones show as 0.
// See docs/usage-telemetry.md.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LOG_GROUP = '/dataops/dataops-v1/conversational/backend';
const DEFAULT_REGION = 'eu-west-1';

export const API_QUERY = [
  'filter Event = "api_request"',
  'stats count(*) as requests, max(@timestamp) as lastSeen by Feature, Actor',
  'limit 10000',
].join(' | ');

export const VIEW_QUERY = [
  'filter Event = "view_opened"',
  'stats count(*) as opens, max(@timestamp) as lastSeen by View, Route, Actor',
  'limit 10000',
].join(' | ');

/** Every feature value the backend can emit (mirrors classifyApiFeature). */
export function catalogFeatures(catalog) {
  return [
    ...catalog.apiFeatures,
    ...Object.entries(catalog.apiSubfeatures).flatMap(([feature, subs]) => subs.map((sub) => `${feature}/${sub}`)),
    ...Object.values(catalog.v1Features),
    ...Object.values(catalog.pageFeatures),
    'other',
    'frontend',
  ].filter((value, index, all) => all.indexOf(value) === index);
}

/** Every workspace route the frontend can report, as {key: route, view}. */
export function registryRoutes(definitions) {
  return Object.entries(definitions)
    .filter(([, definition]) => !definition.canonicalPath)
    .map(([route, definition]) => ({ key: route, view: definition.view }));
}

/** Logs Insights result rows ([{field, value}]) → plain objects. */
export function insightsRows(results) {
  return (results || []).map((row) => Object.fromEntries(row.map(({ field, value }) => [field, value])));
}

/**
 * Fold per-(key, actor) rows into one row per key, adding zero rows for known
 * keys that never appeared, sorted least-used first, then oldest last-seen.
 */
export function summarize(rows, { keyOf, countField, known = [] }) {
  const byKey = new Map(known.map(({ key, ...rest }) => [key, { key, ...rest, total: 0, lastSeen: '', actors: {} }]));
  for (const row of rows) {
    const key = keyOf(row);
    const count = Number(row[countField]) || 0;
    const entry = byKey.get(key) || { key, total: 0, lastSeen: '', actors: {}, unknown: true };
    entry.total += count;
    entry.actors[row.Actor || 'anonymous'] = (entry.actors[row.Actor || 'anonymous'] || 0) + count;
    if ((row.lastSeen || '') > entry.lastSeen) entry.lastSeen = row.lastSeen;
    if (row.View && !entry.view) entry.view = row.View;
    byKey.set(key, entry);
  }
  return [...byKey.values()].sort((a, b) => a.total - b.total
    || a.lastSeen.localeCompare(b.lastSeen) || a.key.localeCompare(b.key));
}

function actorText(actors) {
  return Object.entries(actors).sort((a, b) => b[1] - a[1]).map(([actor, count]) => `${actor} ${count}`).join(', ') || '-';
}

export function formatTable(title, summary, { label }) {
  const header = [label, 'count', 'last seen (UTC)', 'by actor'];
  const body = summary.map((entry) => [
    entry.unknown ? `${entry.key} (not in catalog)` : entry.key,
    String(entry.total),
    entry.lastSeen ? entry.lastSeen.slice(0, 16) : 'never',
    actorText(entry.actors),
  ]);
  const widths = header.map((_, column) => Math.max(...[header, ...body].map((row) => row[column].length)));
  const line = (row) => row.map((cell, column) => (column === 3 ? cell : cell.padEnd(widths[column]))).join('  ');
  return [title, line(header), widths.map((width, column) => '-'.repeat(column === 3 ? 8 : width)).join('  '), ...body.map(line)].join('\n');
}

function parseArgs(argv) {
  const options = { days: 30, region: DEFAULT_REGION, logGroup: DEFAULT_LOG_GROUP, profile: '', json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === '--days') options.days = Number(next());
    else if (arg === '--region') options.region = next();
    else if (arg === '--log-group') options.logGroup = next();
    else if (arg === '--profile') options.profile = next();
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.days) || options.days < 1) throw new Error('--days must be a positive integer');
  return options;
}

const execFileAsync = promisify(execFile);

async function aws(options, args) {
  const base = ['--region', options.region, '--output', 'json', ...(options.profile ? ['--profile', options.profile] : [])];
  const { stdout } = await execFileAsync('aws', [...args, ...base], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout);
}

async function runInsightsQuery(options, query) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - options.days * 86400;
  const { queryId } = await aws(options, [
    'logs', 'start-query', '--log-group-name', options.logGroup,
    '--start-time', String(start), '--end-time', String(end), '--query-string', query,
  ]);
  for (;;) {
    const result = await aws(options, ['logs', 'get-query-results', '--query-id', queryId]);
    if (result.status === 'Complete') return insightsRows(result.results);
    if (!['Scheduled', 'Running'].includes(result.status)) throw new Error(`Logs Insights query ${result.status}`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 11).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  const catalog = JSON.parse(readFileSync(join(ROOT, 'backend', 'src', 'usageCatalog.json'), 'utf8'));
  const { WORKSPACE_ROUTE_DEFINITIONS } = await import(pathToFileURL(join(ROOT, 'frontend', 'src', 'core', 'workspace.js')).href);

  const [apiRows, viewRows] = await Promise.all([runInsightsQuery(options, API_QUERY), runInsightsQuery(options, VIEW_QUERY)]);
  const features = summarize(apiRows, {
    keyOf: (row) => row.Feature,
    countField: 'requests',
    known: catalogFeatures(catalog).map((key) => ({ key })),
  });
  const views = summarize(viewRows, {
    keyOf: (row) => row.Route,
    countField: 'opens',
    known: registryRoutes(WORKSPACE_ROUTE_DEFINITIONS),
  });

  if (options.json) {
    console.log(JSON.stringify({ days: options.days, logGroup: options.logGroup, features, views }, null, 2));
    return;
  }
  console.log(`DataOps usage, last ${options.days} days (${options.logGroup})\n`);
  console.log(formatTable('API features (least used first)', features, { label: 'feature' }));
  console.log('');
  console.log(formatTable('Frontend views (least opened first)', views.map((entry) => ({ ...entry, key: `${entry.key} [${entry.view || '?'}]` })), { label: 'route [view]' }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`usage-report: ${error.message}`);
    process.exit(1);
  });
}
