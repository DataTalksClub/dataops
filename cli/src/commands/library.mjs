import { basename } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { UsageError } from "../errors.mjs";
import { enc, fields, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { multipart } from "./tasks.mjs";
import { fetchObjectBytes, verifyTransferredBytes } from "./files.mjs";

export const librarySummary = "Operations document library: important docs kept outside any Task";
export const libraryHelp = `dataops library - the operations document library (Library tab of Documents)

Usage
  dataops library list [--dossier D] [--type certificate|contract|filing|policy|report|evidence|other] [--tag TAG] [--lifecycle long-lived|task-only] [--q TEXT] [--archived active|archived|all]
  dataops library show <id>
  dataops library set-lifecycle <id> <long-lived|task-only>
  dataops library upload <path> [--title TITLE] [--dossier DOSSIER] [--type TYPE] [--lifecycle LIFECYCLE] [--tags a,b]
  dataops library download <id> [--output PATH]
  dataops library verify <id>
  dataops library archive <id> [--reason TEXT]
  dataops library restore <id>
  dataops library file-from-task <task-id> <file-id> [--title TITLE] [--dossier DOSSIER] [--type TYPE] [--lifecycle LIFECYCLE]
  dataops library file-from-contract <contract-id> [--lifecycle LIFECYCLE]

Uploads file a new object under library/ with sha256 dedup: the same bytes
come back as reused instead of a second object. Filing from a task file or a
signed contract copies the bytes and keeps the original (and, for contracts,
the audit trail) where it is; retries reuse the same library record.
Archive is reversible; nothing is ever deleted through this family.
`;

export const libraryCommands = {
  list,
  show,
  "set-lifecycle": setLifecycle,
  upload,
  download,
  verify,
  archive,
  restore,
  "file-from-task": fileFromTask,
  "file-from-contract": fileFromContract,
};

function query(args) {
  const params = {};
  const dossier = optionalString(args, "dossier");
  const type = optionalString(args, "type");
  const tag = optionalString(args, "tag");
  const lifecycle = optionalString(args, "lifecycle");
  const q = optionalString(args, "q") ?? optionalString(args, "search");
  const archived = optionalString(args, "archived");
  if (dossier) params.dossier = dossier;
  if (type) params.docType = type;
  if (tag) params.tag = tag;
  if (lifecycle) params.lifecycle = lifecycle;
  if (q) params.q = q;
  if (archived) params.archived = archived;
  return params;
}

export async function list(args, io) {
  const api = apiFor(args);
  const items = [];
  let cursor;
  do {
    const page = await api.get("/api/document-library", { query: { ...query(args), cursor } });
    items.push(...(page?.documents?.items || []));
    cursor = page?.documents?.nextCursor;
  } while (cursor);
  const result = { documents: items };
  if (args.json) return result;
  table(io, items, [
    ["ID", (item) => item.id],
    ["TITLE", (item) => item.title],
    ["DOSSIER", (item) => item.dossier],
    ["TYPE", (item) => item.docType],
    ["LIFECYCLE", (item) => item.lifecycle],
    ["SIZE", (item) => String(item.sizeBytes ?? "")],
    ["ARCHIVED", (item) => (item.archivedAt ? "yes" : "")],
  ], "No documents in the library.");
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops library show <id>");
  const result = await apiFor(args).get(`/api/document-library/${enc(id)}`);
  const item = result.document || result;
  if (!args.json) fields(io, [
    ["id", item.id],
    ["title", item.title],
    ["filename", item.filename],
    ["dossier", item.dossier],
    ["type", item.docType],
    ["lifecycle", item.lifecycle],
    ["tags", Array.isArray(item.tags) ? item.tags.join(", ") : undefined],
    ["size", item.sizeBytes],
    ["sha256", item.sha256],
    ["filed from task", item.sourceTaskId ? `${item.sourceTaskId} / ${item.sourceFileId}` : undefined],
    ["signed as", item.sourceContractId],
    ["archived", item.archivedAt],
    ["stored", item.createdAt],
  ]);
  return result;
}

async function setLifecycle(args, io) {
  const usage = "dataops library set-lifecycle <id> <long-lived|task-only>";
  const id = positional(args, 0, usage);
  const lifecycle = positional(args, 1, usage);
  const result = await apiFor(args).patch(`/api/document-library/${enc(id)}`, { lifecycle });
  if (!args.json) io.print(`Set lifecycle for ${id} to ${result.document.lifecycle}.`);
  return result;
}

export async function upload(args, io) {
  const usage = "dataops library upload <path> [--title TITLE] [--dossier DOSSIER] [--type TYPE] [--lifecycle LIFECYCLE]";
  const path = positional(args, 0, usage);
  const api = apiFor(args);
  const bytes = readFileSync(path);
  const entry = {
    title: optionalString(args, "title"),
    dossier: optionalString(args, "dossier"),
    docType: optionalString(args, "type"),
    lifecycle: optionalString(args, "lifecycle"),
  };
  const tags = optionalString(args, "tags");
  const { body, contentType } = multipart(
    { ...entry, ...(tags ? { tags: JSON.stringify(tags.split(",").map((tag) => tag.trim()).filter(Boolean)) } : {}) },
    { name: basename(path), bytes },
  );
  const result = await api.post("/api/document-library", undefined, { rawBody: body, contentType });
  if (!args.json) io.print(result.reused ? `Already in the library as ${result.document.id}.` : `Filed ${path} as ${result.document.id}.`);
  return result;
}

export async function download(args, io) {
  const id = positional(args, 0, "dataops library download <id> [--output PATH]");
  const api = apiFor(args);
  const meta = await api.get(`/api/document-library/${enc(id)}`);
  const item = meta.document || meta;
  const output = optionalString(args, "output") || item.filename;
  if (!output) throw new UsageError("--output is required: the document has no stored name.");
  const link = await api.get(`/api/document-library/${enc(id)}/download`);
  if (!link?.downloadUrl) throw new UsageError("The API did not return a download link for this document.");
  const bytes = await fetchObjectBytes(link.downloadUrl, api.base);
  verifyTransferredBytes(item, bytes);
  const expected = typeof item.sha256 === "string" ? item.sha256 : "";
  if (expected && createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("File storage returned content that does not match the stored sha256.");
  }
  writeFileSync(output, bytes);
  const result = { id, path: output, bytes: bytes.length };
  if (!args.json) io.print(`Saved ${output} (${bytes.length} bytes).`);
  return result;
}

export async function verify(args, io) {
  const id = positional(args, 0, "dataops library verify <id>");
  const result = await apiFor(args).post(`/api/document-library/${enc(id)}/verify`, {});
  if (!args.json) io.print(result.intact ? `Intact: stored bytes match ${result.expected}.` : `Mismatch: expected ${result.expected}, stored ${result.actual}.`);
  return result;
}

export async function archive(args, io) {
  const id = positional(args, 0, "dataops library archive <id> [--reason TEXT]");
  const reason = optionalString(args, "reason");
  const result = await apiFor(args).post(`/api/document-library/${enc(id)}/archive`, reason ? { reason } : {});
  if (!args.json) io.print(`Archived ${id}. The file, its links and backups are kept.`);
  return result;
}

export async function restore(args, io) {
  const id = positional(args, 0, "dataops library restore <id>");
  const result = await apiFor(args).post(`/api/document-library/${enc(id)}/restore`, {});
  if (!args.json) io.print(`Restored ${id} to the library.`);
  return result;
}

export async function fileFromTask(args, io) {
  const usage = "dataops library file-from-task <task-id> <file-id> [--title TITLE] [--dossier DOSSIER] [--type TYPE] [--lifecycle LIFECYCLE]";
  const taskId = positional(args, 0, usage);
  const fileId = positional(args, 1, usage);
  const lifecycle = optionalString(args, "lifecycle");
  const result = await apiFor(args).post("/api/document-library/file-from-task", {
    taskId,
    fileId,
    ...(lifecycle ? { lifecycle } : {}),
    ...(optionalString(args, "title") ? { title: optionalString(args, "title") } : {}),
    ...(optionalString(args, "dossier") ? { dossier: optionalString(args, "dossier") } : {}),
    ...(optionalString(args, "type") ? { docType: optionalString(args, "type") } : {}),
  });
  if (!args.json) io.print(result.reused ? `Already in the library as ${result.document.id}.` : `Filed task file ${fileId} as ${result.document.id}; the original is untouched.`);
  return result;
}

export async function fileFromContract(args, io) {
  const contractId = positional(args, 0, "dataops library file-from-contract <contract-id>");
  const lifecycle = optionalString(args, "lifecycle");
  const result = await apiFor(args).post("/api/document-library/file-from-contract", { contractId, ...(lifecycle ? { lifecycle } : {}) });
  if (!args.json) io.print(result.reused ? `Already in the library as ${result.document.id}.` : `Filed signed contract ${contractId} as ${result.document.id}; the audit trail stays on the contract.`);
  return result;
}
