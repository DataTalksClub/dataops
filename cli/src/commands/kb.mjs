const templateParser = () => import("../../../frontend/src/template-placeholders.js");
import { mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname as parentOf, join as pathJoin, resolve as pathResolve } from "node:path";

import { ApiError } from "../api.mjs";
import { ConflictError, UsageError } from "../errors.mjs";
import { apiMutation, batches, changedPaths, commitFiles, mirrorHistory, planMirror, planPublish, recordedVersions, repositoryName, resolveCommit } from "../knowledgePublish.mjs";
import { enc, fields, integer, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { copyKnowledgeDocument, exportKnowledgeDocument } from "./kb-transfer.mjs";

export const summary = "Explore, read, and search the knowledge base (SOPs, references, templates)";

export const help = `dataops kb - the knowledge base: process docs, SOPs, references, playbooks

Usage
  dataops kb search <query...> [--type sop|reference|template|...] [--domain D]
      [--tag T] [--system S] [--limit N]        Ranked matches with a snippet each
  dataops kb related <task-id|card-id> [--limit N]
                                               Docs for a piece of work: the docs it links,
                                               then search matches for its title/Template
  dataops kb show <doc-id|path> [--meta]       The document's markdown on stdout
  dataops kb tree [folder] [--depth N]         The folder tree with document titles
  dataops kb ls [folder]                       One folder: subfolders and documents
  dataops kb resolve <doc-id|alias|path>       The document's registry record
  dataops kb backlinks <doc-id|path>           Documents that link to it
  dataops kb history <doc-id|path>             Published versions of it
  dataops kb recent [--limit N]                Recently changed docs, newest first: one row
                                               per doc with who changed it and how often
  dataops kb write <doc-id|path> --file F [--create] [--title T] [--type T] [--dry-run]
      [--republish] [--wait SECONDS]           Publish content. Use --republish to record a
                                               new revision of identical content.
                                               A save waits for the authored-content gates
                                               and lands when they pass (default 1800s;
                                               --wait 0 saves once and reports pending)
  dataops kb regenerate --all|<id>           Regenerate task views, indexes, and system pages
  dataops kb deprecate <doc-id> [--replaced-by ID]
  dataops kb archive <doc-id>                Mark a document archived
  dataops kb create <path> --from <doc-id> [--title T]
                                               Copy an existing document to a new path
  dataops kb export <doc-id> [--format md|docx|txt] [--output PATH]
                                               Download a document; docx needs --output
  dataops kb import <path> --file F --source GOOGLE_DOC_URL --id ID --title T
      [--type template|reference] [--format text|markdown] [--output F]
                                               Import an authenticated Google Docs export;
                                               --output prepares a local file without publishing
  dataops kb import-gdoc --path <kb-path> --doc-id GOOGLE_DOC_ID_OR_URL --title T
      [--id ID] [--type template|reference] [--format text|markdown] [--connection-id ID]
      [--output F]
                                               Fetch a Google Docs document through the Dapier
                                               broker and import it like "kb import"; --output
                                               prepares a local file without publishing
  dataops kb publish [--head REV] [--repo DIR] [--changed-since REV] [--dry-run]
                                               Make prod match a knowledge-repo commit; files
                                               edited in prod that Git has not seen are left
                                               alone, and real conflicts exit 5. Refresh the
                                               business-system map while preserving its live intro.
  dataops kb mirror [--head REV] [--repo DIR] [--dry-run]
                                               Bring prod's web edits into the Git working tree:
                                               prod-ahead files byte for byte, files both sides
                                               changed as a three-way merge; conflicts exit 5. Limit work to
                                               paths changed since REV when requested.

Folders and paths may omit the leading "content/". Search runs on the server
against an index of the current knowledge publication; nothing is downloaded.
API keys, tokens and service logins are not in the knowledge base; they live
in the secrets store: dataops secrets list <filter> (e.g. eleven).

Examples
  dataops kb search "sponsor invoice" --type sop --limit 5
  dataops kb related b6fc790f-...            # "what do I read before doing this Task?"
  dataops kb show newsletter.schedule > /tmp/sop.md
  dataops kb tree 01-audience-growth --depth 2
`;

const CONTENT = "content/";

function folderOf(value) {
  if (value === undefined || value === true) return "";
  const text = String(value).replace(/^\/+|\/+$/g, "");
  if (!text || text === "content") return "";
  return text.startsWith(CONTENT) ? text.slice(CONTENT.length) : text;
}

async function documents(api) {
  const payload = await api.get("/docs");
  return Array.isArray(payload?.documents) ? payload.documents : [];
}

function relative(path) {
  return path.startsWith(CONTENT) ? path.slice(CONTENT.length) : path;
}

export async function resolveDocument(api, ref) {
  const { document } = await api.get("/docs/resolve", { query: { ref } });
  return document;
}

export async function operatorNotesForDocument(api, ref) {
  try {
    return (await resolveDocument(api, ref)).operator_notes;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

export function printOperatorNotes(io, notes) {
  if (notes) io.print(`Operator note — ${notes}\n`);
}

export async function search(args, io) {
  const query = args._.join(" ").trim();
  if (!query) throw new UsageError("Usage: dataops kb search <query...> [--type T] [--limit N]");
  const limit = integer(args.limit, "limit") ?? 10;
  const result = await apiFor(args).get("/search", {
    query: {
      q: query,
      source: "docs",
      limit,
      doc_type: optionalString(args, "type"),
      domain: optionalString(args, "domain"),
      tag: optionalString(args, "tag"),
      system: optionalString(args, "system"),
    },
  });
  const results = (result?.results || []).map((item, index) => ({
    rank: index + 1,
    id: item.id,
    path: item.path,
    title: item.title,
    doc_type: item.doc_type,
    domain: item.domain,
    score: item.score ?? null,
    summary: item.summary,
    snippet: item.snippet || item.summary || "",
    tags: item.tags || [],
  }));
  const output = { query, results };
  if (args.json) return output;
  printMatches(io, results, `No documents match "${query}". Looking for an API key or login? Try \`dataops secrets list ${query}\`.`);
  return output;
}

function printMatches(io, results, empty) {
  if (!results.length) {
    io.print(empty);
    return;
  }
  for (const item of results) {
    const score = typeof item.score === "number" ? `  score ${item.score.toFixed(2)}` : "";
    io.print(`${item.rank}. ${item.title} [${item.doc_type || "doc"}]${score}`);
    io.print(`   ${item.id}  ${item.path}`);
    if (item.snippet) io.print(`   ${item.snippet}`);
  }
}

export async function show(args, io) {
  const ref = positional(args, 0, "dataops kb show <doc-id|path>");
  const api = apiFor(args);
  const document = await resolveDocument(api, ref);
  const doc = await api.get("/docs", { query: { path: document.path } });
  const result = { document, path: doc.path, revision: doc.revision, content: doc.content };
  if (args.json) return result;
  printOperatorNotes(io, document.operator_notes);
  if (args.meta) {
    fields(io, [
      ["id", document.id],
      ["title", document.title],
      ["type", document.doc_type],
      ["path", document.path],
      ["summary", document.summary],
      ["tags", document.tags],
      ["systems", document.systems],
      ["related", document.related_docs],
      ["revision", doc.revision],
    ]);
    io.print("");
  }
  io.print(doc.content);
  return result;
}

/** Folders and documents under one folder, from the document registry. */
function children(docs, folder) {
  const prefix = folder ? `${folder}/` : "";
  const folders = new Map();
  const files = [];
  for (const doc of docs) {
    const rel = relative(doc.path);
    if (!rel.startsWith(prefix)) continue;
    const rest = rel.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) files.push(doc);
    else {
      const name = rest.slice(0, slash);
      folders.set(name, (folders.get(name) || 0) + 1);
    }
  }
  return {
    folders: [...folders.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, path: `${prefix}${name}`, documents: count })),
    documents: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

function docSummary(doc) {
  return { id: doc.id, path: doc.path, title: doc.title, doc_type: doc.doc_type, summary: doc.summary };
}

export async function ls(args, io) {
  const folder = folderOf(args._[0]);
  const docs = await documents(apiFor(args));
  const listing = children(docs, folder);
  if (folder && !listing.folders.length && !listing.documents.length) {
    throw new ApiError(404, { error: `No folder content/${folder}` }, "");
  }
  const result = { folder: `${CONTENT}${folder}`.replace(/\/$/, ""), folders: listing.folders, documents: listing.documents.map(docSummary) };
  if (args.json) return result;
  for (const sub of listing.folders) io.print(`${sub.name}/  (${sub.documents} docs)`);
  if (listing.folders.length && !result.documents.length) return result;
  table(io, result.documents, [
    ["ID", (doc) => doc.id],
    ["TYPE", (doc) => doc.doc_type],
    ["TITLE", (doc) => doc.title],
  ], listing.folders.length ? "" : "No documents.");
  return result;
}

export async function tree(args, io) {
  const folder = folderOf(args._[0]);
  const depth = integer(args.depth, "depth") ?? Infinity;
  const docs = await documents(apiFor(args));
  function build(path, level) {
    const listing = children(docs, path);
    return {
      folders: level >= depth ? listing.folders.map((sub) => ({ ...sub, collapsed: true })) : listing.folders.map((sub) => ({ ...sub, ...build(sub.path, level + 1) })),
      documents: listing.documents.map(docSummary),
    };
  }
  const result = { folder: `${CONTENT}${folder}`.replace(/\/$/, ""), ...build(folder, 0) };
  if (args.json) return result;
  function render(node, indent) {
    for (const sub of node.folders) {
      io.print(`${indent}${sub.name}/${sub.collapsed ? ` (${sub.documents} docs)` : ""}`);
      if (!sub.collapsed) render(sub, `${indent}  `);
    }
    for (const doc of node.documents) io.print(`${indent}- ${doc.title} [${doc.doc_type}] ${doc.id}`);
  }
  io.print(`${result.folder}/`);
  render(result, "  ");
  return result;
}

export async function resolve(args, io) {
  const ref = positional(args, 0, "dataops kb resolve <doc-id|alias|path>");
  const document = await resolveDocument(apiFor(args), ref);
  if (args.json) return { document };
  fields(io, Object.entries(document).filter(([, value]) => typeof value !== "object" || Array.isArray(value)));
  return { document };
}

export async function backlinks(args, io) {
  const ref = positional(args, 0, "dataops kb backlinks <doc-id|path>");
  const api = apiFor(args);
  const document = await resolveDocument(api, ref);
  const result = await api.get("/docs/backlinks", { query: { path: document.path } });
  if (args.json) return result;
  table(io, result.backlinks || [], [["PATH", (item) => item.path], ["TITLE", (item) => item.title]], "No backlinks.");
  return result;
}

export async function history(args, io) {
  const ref = positional(args, 0, "dataops kb history <doc-id|path>");
  const api = apiFor(args);
  let path = ref;
  try {
    path = (await resolveDocument(api, ref)).path;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  const result = await api.get("/knowledge/history", { query: { path } });
  if (args.json) return result;
  table(io, result.versions || [], [
    ["REVISION", (item) => item.revision],
    ["TIME", (item) => item.time],
    ["ACTOR", (item) => item.actor],
    ["OPERATION", (item) => item.operation],
    ["MESSAGE", (item) => item.message],
  ], "No published versions.");
  return result;
}

export async function recent(args, io) {
  const api = apiFor(args);
  const limit = integer(args.limit, "limit");
  const result = await api.get("/knowledge/recent", { query: limit ? { limit } : {} });
  if (args.json) return result;
  table(io, result.changes || [], [
    ["TIME", (item) => item.time],
    ["BY", (item) => item.actorName || item.actor],
    ["CHANGE", (item) => `${item.operation}${item.changes > 1 ? ` x${item.changes}` : ""}`],
    ["PATH", (item) => `${relative(item.path)}${item.deleted ? " (deleted)" : ""}`],
  ], "No recent changes.");
  return result;
}

async function validateTemplate(content, document) {
  const { isTemplateDocument, parseTemplatePlaceholders } = await templateParser();
  if (!isTemplateDocument(content, document)) return;
  const { issues } = parseTemplatePlaceholders(content);
  if (issues.length) throw new UsageError(`${document.path}: ${issues.map(issue => issue.message).join(" ")}`);
}

const VALIDATION_WAIT_DEFAULT_SECONDS = 1800;

function validationWaitSeconds(args) {
  const raw = optionalString(args, "wait");
  if (raw === undefined) return VALIDATION_WAIT_DEFAULT_SECONDS;
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 0) throw new UsageError("--wait must be a whole number of seconds (0 saves once, without waiting).");
  return seconds;
}

// A save whose authored-content validation is still running, whose validation
// dispatch failed, or whose base moved while the gates ran is not a rejection:
// the same save lands once the receipt is recorded. Anything else (including a
// failed receipt, which the API reports as a plain rejection) is final.
function pendingValidation(error) {
  if (!(error instanceof ApiError)) return undefined;
  const body = error.body && typeof error.body === "object" ? error.body : undefined;
  const validation = body?.validation && typeof body.validation === "object" ? body.validation : undefined;
  if (validation && (validation.status === "pending" || validation.status === "unavailable")) return validation;
  if (error.status === 409 && /Knowledge changed|awaiting validation/.test(error.message)) return { status: "conflict" };
  return undefined;
}

export async function write(args, io) {
  const usage = "dataops kb write <doc-id|path> --file F [--create] [--title T] [--type T] [--dry-run] [--republish] [--wait SECONDS]";
  const raw = positional(args, 0, usage);
  if (args.file === undefined || args.file === true) throw new UsageError(`--file is required. ${usage}`);
  if (args.republish && (args.create || args.dryRun)) {
    throw new UsageError("--republish requires an existing document and cannot be combined with --create or --dry-run.");
  }
  const content = String(args.file) === "-" ? readFileSync(0, "utf8") : readFileSync(String(args.file), "utf8");
  const api = apiFor(args);
  const isPath = args.create || raw.endsWith(".md") || /[/\\]/.test(raw);
  const path = isPath
    ? (raw.startsWith(CONTENT) ? raw : `${CONTENT}${raw.replace(/^\/+/, "")}`)
    : (await resolveDocument(api, raw)).path;
  await validateTemplate(content, { path, doc_type: optionalString(args, "type") });
  if (args.dryRun) {
    const result = await api.post("/docs/preview-write", {
      path,
      content,
      create: Boolean(args.create),
      title: optionalString(args, "title"),
      doc_type: optionalString(args, "type"),
    });
    if (args.json) return result;
    io.print(`Dry run: ${result.changes?.length || 0} file(s) would be published at revision ${result.revision}.`);
    for (const changed of result.changes || []) io.print(`would update ${changed}`);
    return result;
  }
  // One save attempt, exactly as a single-shot write has always behaved. The
  // guard remembers what the document looked like when the write started so a
  // long validation wait never overwrites someone else's intervening edit.
  const guard = {};
  const saveOnce = async () => {
    let revision;
    try {
      const existing = await api.get("/docs", { query: { path } });
      if (guard.existed === undefined) {
        guard.existed = true;
        guard.content = existing.content;
      } else if (!guard.existed && existing.content !== content) {
        throw new ConflictError(`${path} was created while this write waited for validation. Re-run the write to review it before overwriting it.`);
      } else if (guard.existed && existing.content !== guard.content && existing.content !== content) {
        throw new ConflictError(`${path} changed while this write waited for validation. Re-run the write to review the new content before overwriting it.`);
      }
      const { isTemplateDocument, documentType } = await templateParser();
      await validateTemplate(content, { path, ...(!documentType(content) && isTemplateDocument(existing.content || "", existing) ? { doc_type: "template" } : {}) });
      revision = existing.revision;
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      if (!args.create) throw new UsageError(`${path} does not exist. Pass --create to add it.`);
      guard.existed = false;
      const { revision: head } = await api.get("/knowledge/publication");
      const created = await api.post("/docs", {
        path,
        absent: true,
        expectedRevision: head,
        title: optionalString(args, "title"),
        doc_type: optionalString(args, "type"),
        content,
      });
      revision = created.revision;
    }
    return api.put("/docs", { content, expectedRevision: revision, ...(args.republish ? { republish: true } : {}) }, { query: { path } });
  };
  // The gates run in GitHub Actions and routinely take minutes; a save that
  // exits at the first "pending" answer strands a validated edit until someone
  // re-runs the identical command. Wait for the receipt instead, re-saving
  // (which re-checks the receipt first) until the edit lands, the gates reject
  // it, or the wait budget runs out and the pending answer is reported as-is.
  const waitSeconds = validationWaitSeconds(args);
  const deadline = Date.now() + waitSeconds * 1000;
  const interval = Math.min(20_000, Math.max(250, Math.floor((waitSeconds * 1000) / 30)));
  const announced = new Set();
  for (;;) {
    try {
      const result = await saveOnce();
      if (args.json) return result;
      io.print(`Published ${result.path} (revision ${result.revision}).`);
      for (const warning of result.warnings || []) io.print(`warning: ${warning}`);
      return result;
    } catch (error) {
      const pending = pendingValidation(error);
      if (!pending || Date.now() >= deadline) throw error;
      const key = pending.id || pending.status;
      if (!args.json && !announced.has(key)) {
        announced.add(key);
        io.print(pending.id
          ? `Edit ${pending.id} is pending the authored-content gates${pending.url ? ` (${pending.url})` : ""}; waiting for the result, saving as soon as it lands (up to ${waitSeconds}s; --wait 0 disables waiting).`
          : `The knowledge base changed while this write was being checked; retrying until the validation settles (up to ${waitSeconds}s).`);
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }
}

export async function regenerate(args, io) {
  const id = args._[0] === undefined ? "" : String(args._[0]).trim();
  if (args.all && id) throw new UsageError("Use either --all or one generated document ID.");
  if (!args.all && !id) throw new UsageError("Usage: dataops kb regenerate --all|<id>");
  const result = await apiFor(args).post("/docs/regenerate", args.all ? { all: true } : { id });
  if (args.json) return result;
  if (result.regenerated?.length) {
    for (const path of result.regenerated) io.print(`regenerated ${path}`);
  }
  io.print(result.regenerated?.length
    ? `Regenerated ${result.regenerated.length} generated document(s) at revision ${result.revision}.`
    : `Generated documents are current at revision ${result.revision}.`);
  return result;
}

async function setStatus(args, io, status) {
  const ref = positional(args, 0, `dataops kb ${status === "deprecated" ? "deprecate" : "archive"} <doc-id>`);
  const replacedBy = optionalString(args, "replacedBy");
  const result = await apiFor(args).post("/docs/status", {
    ref,
    status,
    ...(replacedBy ? { replaced_by: replacedBy } : {}),
  });
  if (args.json) return result;
  io.print(`Marked ${result.id} ${status} (revision ${result.revision}).`);
  return result;
}

export async function deprecate(args, io) {
  return setStatus(args, io, "deprecated");
}

export async function archive(args, io) {
  return setStatus(args, io, "archived");
}

export async function publish(args, io) {
  const usage = "dataops kb publish [--head REV] [--repo DIR] [--changed-since REV] [--dry-run]";
  if (args.base !== undefined) throw new UsageError(`--base was removed; use --changed-since to limit path selection. ${usage}`);
  const repo = optionalString(args, "repo") || ".";
  let head;
  try {
    head = resolveCommit(repo, optionalString(args, "head") || "HEAD");
  } catch (error) {
    throw new UsageError(`Cannot resolve the commit in ${repo}: ${String(error.stderr || error.message).trim()}`);
  }
  const api = apiFor(args);
  const manifest = await api.get("/knowledge/manifest");
  let files = commitFiles(repo, head, manifest.roots);
  let prod = manifest.entries;
  const changedSince = optionalString(args, "changedSince");
  if (changedSince) {
    let base;
    try {
      base = resolveCommit(repo, changedSince);
    } catch (error) {
      throw new UsageError(`Cannot resolve --changed-since commit in ${repo}: ${String(error.stderr || error.message).trim()}`);
    }
    const changed = changedPaths(repo, base, head, manifest.roots);
    files = new Map([...files].filter(([file]) => changed.has(file)));
    prod = Object.fromEntries(Object.entries(manifest.entries).filter(([file]) => changed.has(file)));
  }
  for (const [path, file] of files) {
    if (path.endsWith(".md")) await validateTemplate(file.bytes.toString("utf8"), { path });
  }
  const diverged = [...new Set([...files.keys(), ...Object.keys(prod)])]
    .filter((file) => (prod[file]?.sha256 ?? null) !== (files.get(file)?.sha ?? null));
  const recorded = recordedVersions(repo, head, manifest.roots, diverged);
  const plan = await planPublish({
    files, prod, known: (file) => recorded.get(file)?.states ?? new Set(),
    recordedBytes: (file) => recorded.get(file)?.bytes ?? new Map(),
    page: mirrorHistory({
      known: (file) => recorded.get(file)?.states ?? new Set(),
      page: (file, cursor) => api.get("/knowledge/history", { query: { path: file, cursor } }),
      version: (file, revision) => downloadKnowledgeVersion(api, file, revision),
    }),
    version: (file) => downloadKnowledgeVersion(api, file, manifest.revision),
  });
  let revision = manifest.revision;
  if (!args.dryRun && plan.mutations.length) {
    const message = `Publish ${repositoryName(repo)} ${head}`;
    for (const batch of batches(plan.mutations)) {
      revision = (await api.post("/knowledge/publish", { expectedRevision: revision, message, mutations: batch.map(apiMutation) })).revision;
    }
  }
  const result = {
    head, checkedRevision: manifest.revision, revision, dryRun: Boolean(args.dryRun),
    published: plan.mutations.map(({ path, operation }) => ({ path, operation })),
    ahead: plan.ahead, conflicts: plan.conflicts, unchanged: plan.unchanged,
  };
  if (!args.json) {
    const verb = args.dryRun ? "would " : "";
    for (const item of result.published) io.print(`${verb}${item.operation} ${item.path}`);
    for (const file of result.ahead) io.print(`prod ahead (left for the daily mirror) ${file}`);
    if (args.dryRun) io.print(`Dry run: ${result.published.length} file(s) would be published onto revision ${manifest.revision}; ${result.unchanged} already match.`);
    else if (result.published.length) io.print(`Published ${result.published.length} file(s) from ${head.slice(0, 12)} as revision ${revision}; ${result.unchanged} already matched.`);
    else io.print(`Nothing to publish: ${result.unchanged} file(s) already match prod.`);
  }
  if (plan.conflicts.length) {
    const lines = plan.conflicts.map((item) => {
      const change = item.prod === "absent" ? "deleted it" : "edited it";
      const reason = item.reason ?? `prod ${change} in a way Git has not seen, and Git's copy differs from where that edit started`;
      return `  ${item.path} (${reason})`;
    });
    throw new ConflictError(
      `${plan.conflicts.length} file(s) changed both in prod and in Git; they were left untouched${args.dryRun ? "" : ", everything else was published"}:\n${lines.join("\n")}\n`
        + "Merge the prod edit into Git (copy it from the web editor or wait for the daily mirror), then push again.",
      result,
    );
  }
  return result;
}

/**
 * The daily mirror: bring prod's web edits into Git, the reverse of publish.
 * Prod-ahead edits are written into the working tree byte for byte; files
 * both sides changed are merged three ways against the newest prod version
 * Git recorded. Nothing is written to prod, nothing is committed: the caller
 * reviews, commits and pushes the working tree.
 */
export async function mirror(args, io) {
  const usage = "dataops kb mirror [--head REV] [--repo DIR] [--dry-run]";
  const repo = optionalString(args, "repo") || ".";
  let head;
  try {
    head = resolveCommit(repo, optionalString(args, "head") || "HEAD");
  } catch (error) {
    throw new UsageError(`Cannot resolve the commit in ${repo}: ${String(error.stderr || error.message).trim()}`);
  }
  const api = apiFor(args);
  const manifest = await api.get("/knowledge/manifest");
  const files = commitFiles(repo, head, manifest.roots);
  const diverged = [...new Set([...files.keys(), ...Object.keys(manifest.entries)])]
    .filter((file) => (manifest.entries[file]?.sha256 ?? null) !== (files.get(file)?.sha ?? null));
  const recorded = recordedVersions(repo, head, manifest.roots, diverged);
  const plan = await planMirror({
    files, prod: manifest.entries,
    known: (file) => recorded.get(file)?.states ?? new Set(),
    recordedBytes: (file) => recorded.get(file)?.bytes ?? new Map(),
    page: mirrorHistory({
      known: (file) => recorded.get(file)?.states ?? new Set(),
      page: (file, cursor) => api.get("/knowledge/history", { query: { path: file, cursor } }),
      version: (file, revision) => downloadKnowledgeVersion(api, file, revision),
    }),
    version: (file) => manifest.entries[file]
      ? downloadKnowledgeVersion(api, file, manifest.revision)
      : null,
  });
  const result = {
    head, revision: manifest.revision, dryRun: Boolean(args.dryRun),
    applied: plan.writes.map(({ path, operation, merged }) => ({ path, operation, merged })),
    conflicts: plan.conflicts, unchanged: plan.unchanged,
  };
  if (!args.dryRun) for (const write of plan.writes) applyMirrorWrite(repo, write);
  if (!args.json) {
    const verb = args.dryRun ? "would " : "";
    for (const item of plan.writes) io.print(`${verb}${item.merged ? "merged" : item.operation} ${item.path}`);
    for (const item of plan.conflicts) io.print(`conflict (left for a human) ${item.path}: ${item.reason}`);
    if (args.dryRun) io.print(`Dry run: ${plan.writes.length} file(s) would be mirrored from prod revision ${manifest.revision}; ${plan.unchanged} already match.`);
    else io.print(`Mirrored ${plan.writes.length} file(s) from prod revision ${manifest.revision} into the working tree; ${plan.unchanged} already matched.`);
  }
  if (plan.conflicts.length) {
    const lines = plan.conflicts.map((item) => `  ${item.path} (${item.reason})`);
    throw new ConflictError(
      `${plan.conflicts.length} file(s) need a human merge and were left untouched${args.dryRun ? "" : "; the clean mirror was applied to the working tree"}:\n${lines.join("\n")}\n`
        + "Resolve them by hand against prod's copy, commit, and push.",
      result,
    );
  }
  return result;
}

/** Fetch arbitrary managed-file versions through the authenticated download route. */
async function downloadKnowledgeVersion(api, file, revision) {
  const link = await api.get("/knowledge/download", { query: { path: file, revision } });
  if (typeof link?.url !== "string" || !link.url) {
    throw new Error(`The API did not return a download link for ${file}.`);
  }
  let target;
  try {
    target = new URL(link.url, api.base);
  } catch {
    throw new Error(`The download link for ${file} could not be resolved.`);
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new Error(`The download link for ${file} uses an unsupported scheme.`);
  }
  let response;
  try {
    response = await fetch(target, { headers: { Accept: "*/*" }, redirect: "error" });
  } catch {
    throw new Error(`Could not reach file storage to download ${file}.`);
  }
  if (!response.ok) {
    throw new Error(`File storage refused ${file} (HTTP ${response.status}); retry the mirror.`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Write one mirrored path into the working tree, pruning dirs prod emptied. */
function applyMirrorWrite(repo, { path, bytes }) {
  const target = pathJoin(repo, path);
  if (bytes === null) {
    rmSync(target, { force: true });
    let parent = parentOf(target);
    const root = pathResolve(repo);
    while (parent !== root && parent.startsWith(root)) {
      try {
        rmdirSync(parent);
      } catch {
        break;
      }
      parent = parentOf(parent);
    }
    return;
  }
  mkdirSync(parentOf(target), { recursive: true });
  writeFileSync(target, bytes);
}

// ── related: docs for a Task or Card ─────────────────────────────────────────

/** A doc reference inside a link the web app or a Template points at. */
export function docRefFromUrl(url) {
  const text = String(url || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text, "https://placeholder.invalid");
    const path = parsed.searchParams.get("path") || parsed.searchParams.get("doc") || "";
    if (path) return path;
    const docId = parsed.searchParams.get("docId") || parsed.searchParams.get("id") || "";
    if (docId && /\/(docs|knowledge)\b/.test(parsed.pathname)) return docId;
    const contentAt = parsed.pathname.indexOf("/content/");
    if (contentAt !== -1 && parsed.pathname.endsWith(".md")) return decodeURIComponent(parsed.pathname.slice(contentAt + 1));
  } catch {
    return "";
  }
  return "";
}

const NOISE = /\b\d{4}-\d{2}-\d{2}\b|\b\d+\b|[#@]/g;

function searchText(parts) {
  return parts.filter(Boolean).join(" ").replace(NOISE, " ").replace(/\s+/g, " ").trim();
}

async function workItem(api, id) {
  try {
    const task = await api.get(`/api/tasks/${enc(id)}`);
    let card = null;
    if (task.cardId) {
      try {
        card = (await api.get(`/api/cards/${enc(task.cardId)}`)).card;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      }
    }
    return { kind: "task", task, card };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  try {
    const { card } = await api.get(`/api/cards/${enc(id)}`);
    return { kind: "card", task: null, card };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(404, { error: `No Task or Card with id ${id}` }, error.url);
    }
    throw error;
  }
}

export async function related(args, io) {
  const id = positional(args, 0, "dataops kb related <task-id|card-id>");
  const limit = integer(args.limit, "limit") ?? 5;
  const api = apiFor(args);
  const { kind, task, card } = await workItem(api, id);
  const templateId = task?.templateId || card?.templateId;
  let template = null;
  if (templateId) {
    try {
      template = (await api.get(`/api/templates/${enc(templateId)}`)).template;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
  }

  // Explicit links first: the doc the Task's instructions name, then source
  // docs of the Task, its Card, and its Template, then doc links in references.
  const refs = [];
  const add = (ref, via) => {
    const value = String(ref || "").trim();
    if (value && !refs.some((item) => item.ref === value)) refs.push({ ref: value, via });
  };
  add(task?.instructionDocId, "task instructions");
  for (const ref of task?.sourceDocIds || []) add(ref, "task source docs");
  add(docRefFromUrl(task?.instructionsUrl), "task instructions link");
  for (const ref of card?.sourceDocIds || []) add(ref, "card source docs");
  for (const ref of template?.sourceDocIds || []) add(ref, "template source docs");
  for (const item of [...(card?.references || []), ...(template?.references || [])]) {
    add(docRefFromUrl(item?.url), "reference link");
  }

  const linked = [];
  const unresolved = [];
  for (const { ref, via } of refs) {
    try {
      const document = await resolveDocument(api, ref);
      if (!linked.some((item) => item.id === document.id)) linked.push({ ...docSummary(document), via });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      unresolved.push({ ref, via, error: error.message });
    }
  }

  const query = searchText([task?.description, card?.title, template?.name]);
  let matches = [];
  if (query) {
    const found = await api.get("/search", { query: { q: query, source: "docs", limit: limit + linked.length } });
    const linkedPaths = new Set(linked.map((doc) => doc.path));
    matches = (found?.results || [])
      .filter((item) => !linkedPaths.has(item.path))
      .slice(0, limit)
      .map((item, index) => ({
        rank: index + 1,
        id: item.id,
        path: item.path,
        title: item.title,
        doc_type: item.doc_type,
        score: item.score ?? null,
        snippet: item.snippet || item.summary || "",
      }));
  }

  const subject = kind === "task"
    ? { kind, id: task.id, title: task.description, cardId: task.cardId || null, templateId: templateId || null }
    : { kind, id: card.id, title: card.title, templateId: templateId || null };
  const result = { subject, linked, unresolved, query, matches };
  if (args.json) return result;
  io.print(`${kind === "task" ? "Task" : "Card"}: ${subject.title}`);
  if (card && kind === "task") io.print(`Card: ${card.title}`);
  if (template) io.print(`Template: ${template.name}`);
  io.print("");
  io.print("Linked docs");
  if (!linked.length) io.print("  (none linked)");
  for (const doc of linked) io.print(`  ${doc.title} [${doc.doc_type}]  ${doc.id}  (${doc.via})`);
  for (const item of unresolved) io.print(`  unresolved: ${item.ref} (${item.via})`);
  io.print("");
  io.print(`Search matches for "${query}"`);
  printMatches({ print: (line) => io.print(`  ${line}`) }, matches, "No matches.");
  io.print("");
  io.print("Read one with: dataops kb show <doc-id>");
  return result;
}

export async function importDoc(args, io) {
  const { importGoogleDoc } = await import("../kbImport.mjs");
  const raw = positional(args, 0, "dataops kb import <path> --file F --source URL --id ID --title T");
  const file = optionalString(args, "file");
  if (!file) throw new UsageError("--file must name an authenticated Google Docs UTF-8 export");
  const content = importGoogleDoc({
    source: optionalString(args, "source"), id: optionalString(args, "id"),
    title: optionalString(args, "title"), type: optionalString(args, "type"),
    format: optionalString(args, "format"), bytes: readFileSync(file === "-" ? 0 : file),
  });
  const path = raw.startsWith(CONTENT) ? raw : `${CONTENT}${raw.replace(/^\/+/, "")}`;
  if (!path.endsWith(".md") || path.split("/").some((part) => !part || part === "." || part === "..")) throw new UsageError("Import path must be a content Markdown path");
  await validateTemplate(content, { path });
  const output = optionalString(args, "output");
  if (output) {
    writeFileSync(output, content, { flag: "wx", mode: 0o600 });
    const result = { path, id: args.id, output };
    if (!args.json) io.print(`Prepared ${output} (${args.id}).`);
    return result;
  }
  const api = apiFor(args);
  const { revision } = await api.get("/knowledge/publication");
  const result = await api.post("/docs", { path, content, doc_type: args.type || "reference", absent: true, expectedRevision: revision });
  if (!args.json) io.print(`Imported ${path} (${args.id}, revision ${result.revision}).`);
  return { ...result, id: args.id };
}


export async function importGdoc(args, io) {
  const { importGoogleDoc } = await import("../kbImport.mjs");
  const usage = "dataops kb import-gdoc --path <kb-path> --doc-id GOOGLE_DOC_ID_OR_URL --title T";
  const raw = optionalString(args, "path") || positional(args, 0, usage);
  const docId = optionalString(args, "docId") || optionalString(args, "source");
  if (!docId) throw new UsageError(`--doc-id is required (a Google Docs document id or URL). ${usage}`);
  const path = raw.startsWith(CONTENT) ? raw : `${CONTENT}${raw.replace(/^\/+/, "")}`;
  if (!path.endsWith(".md") || path.split("/").some((part) => !part || part === "." || part === "..")) throw new UsageError("Import path must be a content Markdown path");
  const api = apiFor(args);
  const connectionId = optionalString(args, "connectionId");
  const fetched = await api.post("/api/kb/import-gdoc", { docId, ...(connectionId ? { connectionId } : {}) });
  const id = optionalString(args, "id") || path.split("/").pop().replace(/\.md$/, "");
  const content = importGoogleDoc({
    source: fetched.source || docId, id,
    title: optionalString(args, "title"), type: optionalString(args, "type"),
    format: optionalString(args, "format"), bytes: new TextEncoder().encode(fetched.content),
  });
  await validateTemplate(content, { path });
  const output = optionalString(args, "output");
  if (output) {
    writeFileSync(output, content, { flag: "wx", mode: 0o600 });
    const result = { path, id, output, docId: fetched.docId, sha256: fetched.sha256 };
    if (!args.json) io.print(`Prepared ${output} (${id}).`);
    return result;
  }
  const { revision } = await api.get("/knowledge/publication");
  const result = await api.post("/docs", { path, content, doc_type: args.type || "reference", absent: true, expectedRevision: revision });
  if (!args.json) io.print(`Imported ${path} (${id}, revision ${result.revision}).`);
  return { ...result, id, docId: fetched.docId };
}

export const commands = { search, related, show, tree, ls, resolve, backlinks, history, recent, write, regenerate, deprecate, archive, publish, mirror, import: importDoc, "import-gdoc": importGdoc, create: copyKnowledgeDocument, export: exportKnowledgeDocument };
