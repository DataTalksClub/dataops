import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { UsageError } from "../errors.mjs";
import { enc, fields, list as splitList, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { attachVideo } from "../videoUpload.mjs";
import { rewriteVerificationUri } from "./auth.mjs";
import { multipart } from "./tasks.mjs";

export const summary = "Promotion plan: occasions, promo units, approvals, Typefully sync";

export const help = `dataops promotion - the Promotion plan (docs/promotion-plan.md)

Every info-occasion (event Cards, podcast live streams, standalone launches)
with its promo units across channels. New units are drafts by default. A
template or copy-bank draft earns automatic approval only after DataOps verifies
its maintained source and stores a fresh Standing pass for the exact copy.
The score must be strictly below 0.50 and pass any configured stricter
threshold, with no hard tells. Human approval is separate and the owner
reviews custom copy. Scheduling requires approval.
DataOps manages Typefully drafts and records provider evidence. Check the live
Promotion plan SOP before running Typefully reconciliation commands that write:
  dataops kb show sop.audience-growth.manage-the-promotion-plan

Occasion keys: card:<card-id>, podcast-episode:<episode-id>, standalone:<id>

Usage
  dataops promotion plan [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]
  dataops promotion gaps [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]
  dataops promotion queue [--json]
  dataops promotion units [--occasion KEY] [--status ST] [--channel CH] [--schedule-mode MODE] [--unassigned] [--approval human|automatic|none] [--from D] [--to D] [--json]
  dataops promotion channels [--json]
  dataops promotion show <unit-id> [--json]
      The unit, its schedule authority & provider evidence, its comments and its copy versions (newest last).
  dataops promotion attach <unit-id> --occasion KEY [--version N] [--json]
      Attach an unassigned imported Typefully unit to an occasion.
  dataops promotion resolve <unit-id> --resolution keep-dataops|take-typefully|unlink [--version N] [--json]
      Resolve a Typefully sync conflict on a unit.
  dataops promotion restore <unit-id> <n> [--version N] [--json]
      Make version n the current copy again, as a new version (approval is withdrawn as for any copy change).
  dataops promotion attach-video <unit-id> <file> [--no-probe] [--version N] [--json]
      Upload an .mp4, .mov or .webm (up to 1 GB) as the video of an alexey-shorts or dtc-shorts unit, straight to storage.
      With ffprobe/ffmpeg installed it also records the duration and size and uploads a poster frame (--no-probe skips).
      A different video withdraws an approval.
  dataops promotion upload-image <file> [--json]
      Upload a PNG, JPEG, GIF, or WebP image (up to 4 MiB) to DataOps public image storage (POST /api/public-images)
      and print the stored public image ID and immutable https:// URL for use with attach-image.
  dataops promotion attach-image <unit-id> <public-image-id> [--version N] [--json]
      Append an existing DataOps public image before approval and Typefully linking. Attach order is post order.
  dataops promotion replace-image <unit-id> <attached-image-id> <new-public-image-id> [--version N] [--json]
      Replace one attached image in its current position before approval and Typefully linking.
  dataops promotion remove-image <unit-id> <attached-image-id> [--version N] [--json]
      Remove one attached image before approval and Typefully linking.
  dataops promotion mark-published <unit-id> --platform tiktok|instagram|youtube --link URL [--json]
      Record where one platform of an alexey-shorts or dtc-shorts unit was posted by hand (--link= clears it).
      The unit is published once all three platforms have a link.
  dataops promotion create --occasion KEY --channel CH --title TITLE --date YYYY-MM-DD [--time HH:MM]
      [--body TEXT | --body-file PATH] [--origin custom|template|copy-bank --ref REF] [--task TASK-ID] [--url URL]
      [--covers KEY,KEY] [--notes TEXT] [--blocked-by "Orin: Q&A Event page"] [--target "#course-mediagen"]
      [--format post|article|thread|email|message|video] [--platforms linkedin,x,threads,substack]
      [--schedule-mode typefully|external|dataops-auto|manual] [--provider NAME] [--external-id ID]
      [--external-url URL] [--external-scheduled-at ISO] [--external-published-at ISO] [--external-note TEXT]
      [--approval human|none] [--approval-ref REF] [--json]
  dataops promotion update <unit-id> [--channel CH] [--title T] [--body TEXT | --body-file PATH] [--date D] [--time HH:MM]
      [--occasion KEY] [--covers KEY,KEY] [--origin O --ref REF] [--task TASK-ID] [--url URL] [--notes TEXT] [--blocked-by TEXT] [--target TEXT] [--format F]
      [--platforms P,P] [--schedule-mode MODE] [--provider NAME] [--external-id ID] [--external-url URL]
      [--external-scheduled-at ISO] [--external-published-at ISO] [--external-note TEXT]
      [--approval human|automatic|none] [--approval-ref REF] [--version N] [--json]
      --covers replaces the additional occasions. Pass --covers= to clear them.
      External --*-at values need ISO-8601 with Z or an offset (2026-12-11T17:00:00Z); locale and date-only values are refused.
      On an already external unit, --external-note alone (or any single --external-* flag) keeps the saved provider, ID, URL
      and timestamps. A different --provider or --external-id replaces the external evidence.
      --target says where a Slack, email, newsletter or Telegram post goes: "#course-mediagen", "AISHL members".
      Without one the plan shows a target-missing gap. Pass --target= to clear it.
      --format says what kind of piece it is: post, article, thread, email, message or video (optional; --format= clears it).
      The Content queue shows an article as a document; without a format it guesses from the channel and title.
      --platforms says where a Typefully post goes (alexey-social: must list all four, linkedin,x,threads,substack; left out it defaults to all four, fewer is refused).
      The body is the shared text every platform gets; a platform with its own text gets a section under a heading
      line ("X", "X thread 2", "Threads", "Substack") and the shared text then sits under "LinkedIn".
  dataops promotion delete <unit-id> [--version N] [--json]
  dataops promotion approve <unit-id> [--note TEXT] [--approval human|automatic] [--approval-ref REF] [--json]      (owner, signed in personally)
  dataops promotion reject <unit-id> [--note TEXT] [--json]       (owner, signed in personally)
  dataops promotion request-changes <unit-id> --body TEXT [--json] (owner, signed in personally)
      Sends the unit back for new copy: status changes-requested, approval withdrawn.
  dataops promotion reopen <unit-id> [--version N] [--json]                (owner, signed in personally)
      Move an approved, rejected or changes-requested unit back to draft for review. The approval or rejection
      is cleared; an open change request stays on record, marked withdrawn. A post Typefully already queued is
      unscheduled only when DataOps manages its draft; otherwise remove the schedule in Typefully first.
  dataops promotion requests [--json]
      Open change requests, oldest first, with the request and the current copy. Mira's to-do list.
  dataops promotion revise <unit-id> --body-file PATH [--title T] [--note TEXT] [--json]
      Replace the copy of a changes-requested unit (it returns to draft as "Revised" for Alexey),
      then add --note as a comment reply.
  dataops promotion comment <unit-id> --body TEXT [--json]
  dataops promotion comments [--occasion KEY] [--unit ID] [--json]
  dataops promotion corrections [unit-id] [--occasion KEY] [--channel CH] [--approval human|automatic|none] [--json]
      Per-post copy-bank correction notes (rejected copy, Alexey's comment, final approved version).
  dataops promotion correction-add <unit-id> (--rejected TEXT | --rejected-file PATH) --comment TEXT [--approved TEXT | --approved-file PATH] [--version N] [--json]
  dataops promotion correction-edit <unit-id> <correction-id> [--rejected TEXT | --rejected-file PATH] [--comment TEXT] [--approved TEXT | --approved-file PATH] [--version N] [--json]
  dataops promotion correction-delete <unit-id> <correction-id> [--version N] [--json]
  dataops promotion copy-bank-sync --dir PATH [--unit ID] [--channel CH] [--approval human|automatic|none] [--dry-run] [--json]
      Sync DataOps correction notes into copy-bank Markdown files (updates matching files' "Corrections / Rejected versions" section and writes corrections.md).
  dataops promotion feedback [--since DATE] [--until DATE] [--kind K,K] [--channel CH,CH] [--by ID] [--limit N] [--jsonl | --json]
      The permanent feedback log, oldest first: every change request (with its inline quotes), comment, rejection,
      approval, owner edit, rewrite, restore and reopen, each with the copy it was about and the post's channel,
      account, format and campaign. Kinds: change-request, comment, rejection, approval, edit, rewrite, restore, reopen.
      --jsonl prints one entry per line, for refining the post-writing skills. Reads every page unless --limit.
  dataops promotion score <unit-id> [--threshold N] [--slop-detect PATH] [--dry-run] [--json]
  dataops promotion score --pending [--stale-only] [--threshold N] [--slop-detect PATH] [--dry-run] [--json]
      Score English draft copy with slop-detect (voi-slop-detect-380M, default threshold 0.18)
      and store score, flagged phrases, scored-at, and text hash on the draft. Non-English drafts are skipped.
      A stored pass can approve source-backed copy. Use --dry-run to preview without saving.
  dataops promotion sync <unit-id> [--status scheduled|published|approved] [--schedule-mode MODE]
      [--typefully-draft ID] [--typefully-post ID] [--typefully-set ID] [--typefully-url URL]
      [--provider NAME] [--external-id ID] [--external-url URL] [--external-scheduled-at ISO]
      [--external-published-at ISO] [--external-note TEXT] [--scheduled-at ISO] [--published-at ISO] [--url URL] [--json]
  dataops promotion sync --file sync.json [--json]
      sync.json: {"records": [{"unitId" | "typefully": {"draftId", ...}, "status", "externalUrl"}]}
  dataops promotion retro-link [--apply] [--set ID,ID] [--json]
      Match existing Typefully drafts (default sets 188312,182343) to DataOps units. Dry-run by default; pass --apply to set management fields only.
  dataops promotion typefully-status [--json]
      Show per-set Typefully sync freshness, conflicted units, and unassigned imported Typefully units.
  dataops promotion typefully-push [UNIT-ID ...] [--dry-run] [--json]
      Create/schedule the managed Typefully draft for approved Typefully-channel units that have none (for example
      auto-approved template units). Without ids it covers every such approved unit. Units it cannot push (past-dated,
      approval not holding, Typefully error) are listed as stuck with the reason; fix the date with promotion update.
  dataops promotion typefully-sync [--dry-run] [--set ID,ID] [--pick] [--json]
  dataops promotion typefully-sync --link DRAFT:UNIT[,DRAFT:UNIT] [--json]
  dataops promotion typefully-sync --ignore SET:DRAFT[,SET:DRAFT] | --unignore SET:DRAFT [--json]
      Repeatable: connects Typefully drafts (sets 188312,182343) to posts here. Links every confident pair on its own
      (same set and platform, nearly the same copy, compatible date), then lists the rest one at a time with the best
      guess and the reason it was not linked. --pick asks about each (terminal only): link, pick another, or i to
      ignore a draft that is not in DataOps (remembered). --dry-run shows what it would do. Linking takes in the draft's
      enabled platforms (and, for an approved or scheduled post, its per-platform text). A linked draft changed in
      Typefully since the last sync (platform switched on or off, text edited) is brought into its post. Typefully
      drafts are never published, moved or edited by this command. Follow the live Promotion plan SOP before applying changes.
  dataops promotion copy (--units ID,ID | --from KEY) --to KEY [--keep-dates] [--json]
  dataops promotion occasion <key> [--title T --date D --kind launch|course|lightning-lesson|event|other --card ID]
      [--not-needed REASON | --required] [--notes TEXT] [--json]
  dataops promotion apply-playbook --occasion KEY --playbook ID [--json]
  dataops promotion playbooks [--json]
  dataops promotion playbook <id> --file playbook.json [--json]
      playbook.json: {"name", "description", "sourceRef", "steps": [{"key", "offsetDays", "channel", "title", "copyRef"}]}
  dataops promotion import --file inventory.(json|md) [--dry-run] [--json]
      JSON: {"occasions": [{"ref" | "key", "title", "date", "kind"}], "units": [{"occasionRef" | "occasionKey", "channel",
      "covers": ["KEY"], "title", "plannedDate", "status", "origin", "body", "scheduledAt",
      "typefully": {"draftId", "socialSetId", "postId", "url"}}]}
      Markdown: the first table whose header has occasion, date, channel, title columns (plus optional status, origin,
      ref, covers, typefully draft, typefully post, scheduled at, url, body).
      --dry-run validates and previews each row without saving.

Examples
  dataops promotion gaps --json
  dataops promotion requests --json
  dataops promotion feedback --since 2026-12-01 --kind change-request,edit --jsonl > feedback.jsonl
  dataops promotion revise 1b2c --body-file new.md --note "Cut the hook to nine words"
  dataops promotion create --occasion card:6f1c --channel alexey-linkedin --title "Main announcement" --date 2026-12-10 --body-file post.md
  dataops promotion create --occasion card:6f1c --channel telegram --title Reminder --date 2026-12-18 --origin copy-bank --ref bots-management:context/courses/llm-zoomcamp/copy-bank/telegram/reminder.md
  dataops promotion sync 1b2c --typefully-draft 8812 --scheduled-at 2026-12-10T09:00:00Z --status scheduled
  dataops promotion create --occasion card:6f1c --channel maven-broadcast --title "Cohort reminder" --date 2026-12-15 --schedule-mode external --provider maven --external-id mb-42 --external-scheduled-at 2026-12-15T14:00:00Z
  dataops promotion attach 9f8e --occasion card:6f1c
  dataops promotion resolve 1b2c --resolution take-typefully
  dataops promotion typefully-status
  dataops promotion copy --from card:6f1c --to card:9a7e
  dataops promotion typefully-sync --dry-run
`;

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read ${path}: ${error.message}`);
  }
}

function readJson(path) {
  try {
    return JSON.parse(readText(path));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${path} is not valid JSON: ${error.message}`);
  }
}

const APPROVAL_MARKS = new Set(["human", "automatic", "none"]);
const SCHEDULE_MODES = new Set(["typefully", "external", "dataops-auto", "manual"]);
const TYPEFULLY_RESOLUTIONS = new Set(["keep-dataops", "take-typefully", "unlink"]);

function approvalArg(args) {
  const value = optionalString(args, "approval");
  if (value === undefined) return undefined;
  if (!APPROVAL_MARKS.has(value)) {
    throw new UsageError("--approval must be one of: human, automatic, none.");
  }
  return value;
}

function scheduleModeArg(args) {
  const primary = optionalString(args, "scheduleMode");
  const alias = optionalString(args, "mode");
  if (primary !== undefined && alias !== undefined) {
    throw new UsageError("Use --schedule-mode or --mode, not both.");
  }
  const value = primary !== undefined ? primary : alias;
  if (value === undefined) return undefined;
  if (!SCHEDULE_MODES.has(value)) {
    throw new UsageError("--schedule-mode must be one of: typefully, external, dataops-auto, manual.");
  }
  return value;
}

function externalScheduleArg(args, { allowPlainTimestamps = true } = {}) {
  const ext = {};
  const provider = optionalString(args, "provider");
  if (provider !== undefined) ext.provider = provider;
  const externalId = optionalString(args, "externalId");
  if (externalId !== undefined) ext.externalId = externalId;
  const externalUrl = optionalString(args, "externalUrl");
  if (externalUrl !== undefined) ext.url = externalUrl;
  const extSched = optionalString(args, "externalScheduledAt");
  const plainSched = allowPlainTimestamps ? optionalString(args, "scheduledAt") : undefined;
  if (extSched !== undefined && plainSched !== undefined) {
    throw new UsageError("Use --external-scheduled-at or --scheduled-at, not both.");
  }
  const scheduledAt = extSched !== undefined ? extSched : plainSched;
  if (scheduledAt !== undefined) ext.scheduledAt = scheduledAt;
  const extPub = optionalString(args, "externalPublishedAt");
  const plainPub = allowPlainTimestamps ? optionalString(args, "publishedAt") : undefined;
  if (extPub !== undefined && plainPub !== undefined) {
    throw new UsageError("Use --external-published-at or --published-at, not both.");
  }
  const publishedAt = extPub !== undefined ? extPub : plainPub;
  if (publishedAt !== undefined) ext.publishedAt = publishedAt;
  const externalNote = optionalString(args, "externalNote");
  if (externalNote !== undefined) ext.note = externalNote;
  return Object.keys(ext).length ? ext : undefined;
}

function normalizeSyncStates(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "object") {
    return Object.entries(raw).map(([socialSetId, state]) => ({
      socialSetId,
      ...(state && typeof state === "object" ? state : {}),
    }));
  }
  return [];
}

function unitApprovalMark(unit) {
  if (unit?.approvalMark && APPROVAL_MARKS.has(unit.approvalMark)) return unit.approvalMark;
  if (unit?.approval?.mark && APPROVAL_MARKS.has(unit.approval.mark)) return unit.approval.mark;
  if (unit?.approval?.mode === "auto") return "automatic";
  return "none";
}

function versionArg(args) {
  if (args.version === undefined) return undefined;
  const version = Number(args.version);
  if (!Number.isSafeInteger(version) || version < 1) throw new UsageError("--version must be a positive integer.");
  return version;
}

function unitFields(args) {
  const body = {};
  const map = [
    ["occasion", "occasionKey"], ["channel", "channel"], ["title", "title"], ["date", "plannedDate"], ["time", "plannedTime"],
    ["task", "taskId"], ["url", "externalUrl"], ["notes", "notes"], ["blockedBy", "blockedBy"],
    ["target", "target"], ["format", "format"],
  ];
  for (const [flag, key] of map) {
    const value = optionalString(args, flag);
    if (value !== undefined) body[key] = value;
  }
  const covers = optionalString(args, "covers");
  if (covers !== undefined) body.covers = splitList(covers);
  const platforms = optionalString(args, "platforms");
  if (platforms !== undefined) body.platforms = splitList(platforms);
  const bodyText = optionalString(args, "body");
  const bodyFile = optionalString(args, "bodyFile");
  if (bodyText !== undefined && bodyFile !== undefined) throw new UsageError("Use --body or --body-file, not both.");
  if (bodyText !== undefined) body.body = bodyText;
  if (bodyFile !== undefined) body.body = readText(bodyFile);
  const origin = optionalString(args, "origin");
  const ref = optionalString(args, "ref");
  if (origin !== undefined || ref !== undefined) body.origin = { type: origin || "custom", ...(ref ? { ref } : {}) };
  const approval = approvalArg(args);
  if (approval !== undefined) body.approval = approval;
  const approvalRef = optionalString(args, "approvalRef");
  if (approvalRef !== undefined) body.approvalRef = approvalRef;
  const approvedBy = optionalString(args, "approvedBy");
  if (approvedBy !== undefined) body.approvedBy = approvedBy;
  const scheduleMode = scheduleModeArg(args);
  if (scheduleMode !== undefined) body.scheduleMode = scheduleMode;
  const externalSchedule = externalScheduleArg(args, { allowPlainTimestamps: true });
  if (externalSchedule !== undefined) body.externalSchedule = externalSchedule;
  return body;
}

function formatTypefullyEvidence(tf) {
  if (!tf) return "";
  return [
    tf.socialSetId && `set ${tf.socialSetId}`,
    tf.draftId && `draft ${tf.draftId}`,
    tf.postId && `post ${tf.postId}`,
    tf.syncState && `sync:${tf.syncState}`,
    tf.publishState && `publish:${tf.publishState}`,
    tf.failedPlatforms?.length && `failed:${tf.failedPlatforms.join(",")}`,
    tf.remoteUpdatedAt && `remote ${tf.remoteUpdatedAt}`,
  ].filter(Boolean).join(", ");
}

function formatExternalSchedule(ext) {
  if (!ext) return "";
  return [
    ext.provider,
    ext.externalId && `id ${ext.externalId}`,
    ext.scheduledAt && `scheduled ${ext.scheduledAt}`,
    ext.publishedAt && `published ${ext.publishedAt}`,
    ext.url,
    ext.note && `(${ext.note})`,
  ].filter(Boolean).join(" · ");
}

function formatAutoDispatch(ad) {
  if (!ad) return "";
  return [
    ad.status,
    ad.queueId && `queue ${ad.queueId}`,
    ad.messageId && `msg ${ad.messageId}`,
    ad.scheduledAt && `at ${ad.scheduledAt}`,
    ad.sentAt && `sent ${ad.sentAt}`,
    ad.error && `error: ${ad.error}`,
  ].filter(Boolean).join(" · ");
}

function unitScheduleSummary(unit) {
  const mode = unit?.scheduleMode;
  if (mode === "typefully" || (!mode && unit?.typefully)) {
    const tf = unit?.typefully;
    const parts = [
      tf?.draftId && `draft:${tf.draftId}`,
      tf?.syncState && tf.syncState !== "in_sync" && tf.syncState,
    ].filter(Boolean);
    return parts.length ? `${mode || "typefully"} (${parts.join(", ")})` : (mode || "typefully");
  }
  if (mode === "external" || (!mode && unit?.externalSchedule)) {
    const ext = unit?.externalSchedule;
    const parts = [ext?.provider, ext?.externalId].filter(Boolean);
    return parts.length ? `external (${parts.join(":")})` : "external";
  }
  if (mode === "dataops-auto" || (!mode && unit?.autoDispatch)) {
    const ad = unit?.autoDispatch;
    const parts = [ad?.status, ad?.queueId && `q:${ad.queueId}`].filter(Boolean);
    return parts.length ? `dataops-auto (${parts.join(", ")})` : "dataops-auto";
  }
  if (mode === "manual") {
    const parts = [unit?.taskId && `task:${unit.taskId}`, unit?.externalUrl && "url"].filter(Boolean);
    return parts.length ? `manual (${parts.join(", ")})` : "manual";
  }
  return "";
}

function summarizeModes(unitList) {
  const counts = new Map();
  for (const u of unitList || []) {
    if (!u?.scheduleMode) continue;
    counts.set(u.scheduleMode, (counts.get(u.scheduleMode) || 0) + 1);
  }
  return [...counts.entries()].map(([mode, count]) => `${mode}:${count}`).join(",");
}

function unitLine(unit) {
  return [
    ["id", unit.id],
    ["occasion", unit.needsOccasion ? `${unit.occasionKey || "(none)"} (unassigned)` : unit.occasionKey],
    ["covers", unit.covers?.join(", ")],
    ["channel", unit.channel],
    ["platforms", unit.platforms?.join(", ")],
    ["title", unit.title],
    ["planned", `${unit.plannedDate}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`],
    ["status", unit.status],
    ["schedule mode", unit.scheduleMode],
    ["approval", unitApprovalMark(unit)],
    ["approved by", unit.approvedBy || unit.approval?.by],
    ["approved at", unit.approvedAt || unit.approval?.at],
    ["approval ref", unit.approvalRef || unit.approval?.ref],
    ["origin", `${unit.origin?.type || "custom"}${unit.origin?.ref ? ` ${unit.origin.ref}` : ""}`],
    ["target", unit.target],
    ["format", unit.format],
    ["blocked by", unit.blockedBy],
    ["video", unit.media ? `${unit.media.name} (${(unit.media.size / 1024 ** 2).toFixed(1)} MB${unit.media.durationSec ? `, ${unit.media.durationSec}s` : ""}${unit.media.width ? `, ${unit.media.width}×${unit.media.height}` : ""})` : ""],
    ...(unit.images || []).map((image, index) => [
      `image ${index + 1}`, `${image.publicImageId} (SHA-256 ${image.sha256})`,
    ]),
    ["published", unit.publishedUrls ? Object.entries(unit.publishedUrls).map(([platform, url]) => `${platform} ${url}`).join(", ") : ""],
    ["typefully receipts", unit.typefully?.publishedUrls ? Object.entries(unit.typefully.publishedUrls).map(([platform, url]) => `${platform} ${url}`).join(", ") : ""],
    ["typefully failed", unit.typefully?.failedPlatforms?.length ? unit.typefully.failedPlatforms.join(", ") : ""],
    ["typefully", formatTypefullyEvidence(unit.typefully)],
    ["external schedule", formatExternalSchedule(unit.externalSchedule)],
    ["auto dispatch", formatAutoDispatch(unit.autoDispatch)],
    ["scheduled at", unit.typefully?.scheduledAt || unit.externalSchedule?.scheduledAt || unit.autoDispatch?.scheduledAt],
    ["task", unit.taskId],
    ["external url", unit.externalUrl],
    ["rejection", unit.rejection?.note],
    ["change request", unit.changeRequest ? `${unit.changeRequest.body} (${unit.changeRequest.by}, ${unit.changeRequest.at}${unit.changeRequest.revisedAt ? `; revised ${unit.changeRequest.revisedAt}` : ""}${unit.changeRequest.withdrawnAt ? `; withdrawn ${unit.changeRequest.withdrawnAt}` : ""})` : ""],
    ["notes", unit.notes],
    ["slop score", unit.slopScore ? `${unit.slopScore.score.toFixed(3)} (${unit.slopScore.pass ? "pass" : "fail"}${unit.slopScore.band ? `, ${unit.slopScore.band}` : ""}${unit.slopScore.stale ? ", stale" : ""}; scored ${unit.slopScore.scoredAt}${unit.slopScore.flaggedPhrases?.length ? `; flagged: ${unit.slopScore.flaggedPhrases.join(", ")}` : ""})` : ""],
    ["body", unit.body],
    ["version", unit.version],
  ];
}

const unitColumns = [
  ["ID", (u) => u.id],
  ["DATE", (u) => u.plannedDate],
  ["CHANNEL", (u) => u.channel],
  ["TARGET", (u) => u.target || ""],
  ["STATUS", (u) => u.status],
  ["SCHEDULE", (u) => unitScheduleSummary(u)],
  ["APPROVAL", (u) => unitApprovalMark(u)],
  ["ORIGIN", (u) => u.origin?.type],
  ["OCCASION", (u) => (u.needsOccasion ? "(unassigned)" : u.occasionKey)],
  ["TITLE", (u) => u.title],
];

export async function plan(args, io) {
  const result = await apiFor(args).get("/api/promotion/plan", { query: { from: optionalString(args, "from"), to: optionalString(args, "to") } });
  if (!args.json) {
    table(io, result.occasions || [], [
      ["DATE", (o) => o.date || ""],
      ["KIND", (o) => o.kind],
      ["KEY", (o) => o.key],
      ["UNITS", (o) => o.units.length],
      ["DRAFT", (o) => o.counts.draft],
      ["MODES", (o) => summarizeModes(o.units)],
      ["GAPS", (o) => o.gaps.map((gap) => gap.code).join(",")],
      ["TITLE", (o) => o.title],
    ], "No occasions in the window.");
    if (result.unassignedUnits?.length) {
      io.print(`\nUnassigned Typefully units: ${result.unassignedUnits.length} (run: dataops promotion units --unassigned)`);
    }
  }
  return result;
}

export async function gaps(args, io) {
  const result = await apiFor(args).get("/api/promotion/plan", { query: { from: optionalString(args, "from"), to: optionalString(args, "to") } });
  const payload = { window: result.window, gaps: result.gaps };
  if (!args.json) {
    table(io, result.gaps || [], [
      ["DATE", (g) => g.date || ""],
      ["SEVERITY", (g) => g.severity],
      ["GAP", (g) => g.code],
      ["OCCASION", (g) => g.occasionKey],
      ["TITLE", (g) => g.title],
      ["WHY", (g) => g.message],
    ], "No coverage gaps.");
  }
  return payload;
}

export async function queue(args, io) {
  const result = await apiFor(args).get("/api/promotion/queue");
  if (!args.json) table(io, result.units || [], unitColumns, "The queue is empty.");
  return result;
}

export async function units(args, io) {
  const query = {};
  for (const name of ["occasion", "status", "channel", "from", "to"]) {
    const value = optionalString(args, name);
    if (value !== undefined) query[name] = value;
  }
  const approval = approvalArg(args);
  if (approval !== undefined) query.approval = approval;
  const scheduleMode = scheduleModeArg(args);
  if (scheduleMode !== undefined) query.scheduleMode = scheduleMode;
  if (args.unassigned === true) query.unassigned = "true";
  const result = await apiFor(args).get("/api/promotion/units", { query });
  if (!args.json) table(io, result.units || [], unitColumns, "No units match.");
  return result;
}

export async function channels(args, io) {
  const result = await apiFor(args).get("/api/promotion/channels");
  if (!args.json) table(io, result.channels || [], [["ID", (c) => c.id], ["LABEL", (c) => c.label], ["TYPEFULLY", (c) => (c.typefully ? "yes" : "")]]);
  return result;
}

function versionNote(entry) {
  if (entry.kind === "restore") return `from v${entry.from}`;
  return entry.note || "";
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops promotion show <unit-id>");
  const result = await apiFor(args).get(`/api/promotion/units/${enc(id)}`);
  if (!args.json) {
    fields(io, unitLine(result.unit));
    const comments = result.unit?.comments || [];
    if (comments.length) {
      io.print("");
      table(io, comments, [
        ["AT", (c) => c.at],
        ["BY", (c) => c.by],
        ["COMMENT", (c) => c.body],
      ]);
    }
    const correctionsList = result.unit?.corrections || [];
    if (correctionsList.length) {
      io.print("");
      io.print(`Corrections (${correctionsList.length}):`);
      for (const item of correctionsList) {
        io.print(`- [${item.id}] (${item.updatedAt} by ${item.updatedBy})`);
        io.print(`  Comment: ${item.comment}`);
        io.print(`  Rejected copy: ${item.rejectedCopy}`);
        const approved = item.approvedCopy || result.unit?.body || "";
        if (approved) io.print(`  Approved copy: ${approved}${item.approvedCopy ? "" : " (current copy)"}`);
      }
    }
    const versions = result.unit?.versions || [];
    if (versions.length) {
      io.print("");
      table(io, versions, [
        ["V", (v) => v.n],
        ["KIND", (v) => v.kind],
        ["AT", (v) => v.at],
        ["BY", (v) => v.by],
        ["CHARS", (v) => (v.body || "").length],
        ["NOTE", versionNote],
      ]);
    }
  }
  return result;
}

export async function restore(args, io) {
  const usage = "dataops promotion restore <unit-id> <n>";
  const id = positional(args, 0, usage);
  const n = Number(positional(args, 1, usage));
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError("<n> must be a version number (see dataops promotion show).");
  const version = versionArg(args);
  const result = await apiFor(args).post(`/api/promotion/units/${enc(id)}/restore`, { n, ...(version !== undefined ? { version } : {}) });
  if (!args.json) {
    const latest = result.unit.versions[result.unit.versions.length - 1];
    io.print(`Restored v${n} of ${id} as v${latest.n}; status ${result.unit.status}.`);
  }
  return result;
}

export async function attachVideoCommand(args, io) {
  const usage = "dataops promotion attach-video <unit-id> <file>";
  const id = positional(args, 0, usage);
  const file = positional(args, 1, usage);
  const steps = { poster: "Uploading the poster frame…", video: "Uploading the video…", attach: "Attaching it…" };
  const result = await attachVideo(apiFor(args), id, file, {
    probe: args.noProbe !== true,
    version: versionArg(args),
    onProgress: (step) => { if (!args.json) io.print(steps[step]); },
  });
  if (!args.json) {
    const media = result.unit.media;
    const facts = [
      `${(media.size / 1024 ** 2).toFixed(1)} MB`,
      media.durationSec && `${media.durationSec}s`,
      media.width && media.height && `${media.width}×${media.height}`,
      media.posterKey && "poster frame",
    ].filter(Boolean).join(", ");
    io.print(`Attached ${media.name} to ${id} (${facts}); status ${result.unit.status}.`);
  }
  return result;
}

export async function uploadImageCommand(args, io) {
  const usage = "dataops promotion upload-image <file> [--json]";
  const filePath = positional(args, 0, usage);
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (err) {
    throw new UsageError(`Could not read image file "${filePath}": ${err.message}`);
  }
  if (!bytes || bytes.length === 0) {
    throw new UsageError(`Image file "${filePath}" is empty.`);
  }
  const api = apiFor(args);
  const { body, contentType } = multipart({}, { name: path.basename(filePath), bytes });
  const rawResult = await api.post("/api/public-images", undefined, {
    rawBody: body,
    contentType,
  });
  const imageObj = rawResult?.image
    ? {
        ...rawResult.image,
        url: rawResult.image.url ? rewriteVerificationUri(rawResult.image.url, api.base) : rawResult.image.url,
      }
    : rawResult?.image;
  const result = { ...rawResult, image: imageObj };
  if (!args.json) {
    if (!imageObj?.id || !imageObj?.url) {
      throw new UsageError("Upload succeeded but did not return a public image ID and URL.");
    }
    const dimensions = imageObj.width && imageObj.height ? `${imageObj.width}x${imageObj.height}` : undefined;
    fields(io, [
      ["id", imageObj.id],
      ["url", imageObj.url],
      ["path", imageObj.path],
      ["contentType", imageObj.contentType],
      ["sizeBytes", imageObj.sizeBytes],
      ["dimensions", dimensions],
    ]);
  }
  return result;
}

export async function attachImageCommand(args, io) {
  const usage = "dataops promotion attach-image <unit-id> <public-image-id>";
  const id = positional(args, 0, usage);
  const publicImageId = positional(args, 1, usage);
  const version = versionArg(args);
  const result = await apiFor(args).put(`/api/promotion/units/${enc(id)}/image`, {
    publicImageId, ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) io.print(`Attached ${publicImageId} to ${id}. ${result.unit.images.length} image(s).`);
  return result;
}

export async function replaceImageCommand(args, io) {
  const usage = "dataops promotion replace-image <unit-id> <attached-image-id> <new-public-image-id>";
  const id = positional(args, 0, usage);
  const attachedImageId = positional(args, 1, usage);
  const publicImageId = positional(args, 2, usage);
  const version = versionArg(args);
  const result = await apiFor(args).put(`/api/promotion/units/${enc(id)}/image/${enc(attachedImageId)}`, {
    publicImageId, ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) io.print(`Replaced ${attachedImageId} with ${publicImageId} on ${id}.`);
  return result;
}

export async function removeImageCommand(args, io) {
  const usage = "dataops promotion remove-image <unit-id> <attached-image-id>";
  const id = positional(args, 0, usage);
  const attachedImageId = positional(args, 1, usage);
  const version = versionArg(args);
  const result = await apiFor(args).delete(`/api/promotion/units/${enc(id)}/image/${enc(attachedImageId)}`, undefined, { query: { version } });
  if (!args.json) io.print(`Removed ${attachedImageId} from ${id}.`);
  return result;
}

const SHORT_PLATFORMS = ["tiktok", "instagram", "youtube"];

export async function markPublished(args, io) {
  // --link, not --url: --url names the portal for every command.
  const id = positional(args, 0, "dataops promotion mark-published <unit-id> --platform tiktok|instagram|youtube --link URL");
  const platform = optionalString(args, "platform");
  if (!SHORT_PLATFORMS.includes(platform)) throw new UsageError(`--platform must be one of: ${SHORT_PLATFORMS.join(", ")}.`);
  const url = args.link === true ? undefined : args.link;
  if (url === undefined) throw new UsageError("--link URL is required (pass --link= to clear it).");
  const version = versionArg(args);
  const result = await apiFor(args).post(`/api/promotion/units/${enc(id)}/published`, {
    platform, url: String(url), ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) io.print(`${url ? `Recorded the ${platform} post` : `Cleared the ${platform} link`} on ${id}; status ${result.unit.status}.`);
  return result;
}

export async function comment(args, io) {
  const id = positional(args, 0, "dataops promotion comment <unit-id> --body TEXT");
  const body = optionalString(args, "body");
  if (!body) throw new UsageError("--body TEXT is required.");
  const api = apiFor(args);
  const result = await api.post(`/api/promotion/units/${enc(id)}/comments`, {
    body,
    ...(versionArg(args) !== undefined ? { version: versionArg(args) } : {}),
  });
  if (!args.json) io.print(`Comment added to ${id} (${result.comment.at}).`);
  return result;
}

export async function comments(args, io) {
  const query = {};
  const occasion = optionalString(args, "occasion");
  const unit = optionalString(args, "unit");
  if (occasion !== undefined) query.occasion = occasion;
  if (unit !== undefined) query.unitId = unit;
  const result = await apiFor(args).get("/api/promotion/comments", { query });
  if (!args.json) {
    table(io, result.comments || [], [
      ["AT", (item) => item.comment?.at || ""],
      ["BY", (item) => item.comment?.by || ""],
      ["UNIT", (item) => item.unitId],
      ["CHANNEL", (item) => item.channel],
      ["TITLE", (item) => item.unitTitle],
      ["COMMENT", (item) => item.comment?.body || ""],
    ], "No comments.");
  }
  return result;
}

function readTextFlag(args, textFlag, fileFlag) {
  const inline = optionalString(args, textFlag);
  const file = optionalString(args, fileFlag);
  if (inline !== undefined && file !== undefined) {
    throw new UsageError(`Use --${textFlag} or --${fileFlag.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}, not both.`);
  }
  if (inline !== undefined) return inline;
  if (file !== undefined) return readText(file);
  return undefined;
}

export async function corrections(args, io) {
  const query = {};
  const unitId = args._[0] ? String(args._[0]) : optionalString(args, "unit");
  if (unitId !== undefined) query.unitId = unitId;
  const occasion = optionalString(args, "occasion");
  const channel = optionalString(args, "channel");
  if (occasion !== undefined) query.occasion = occasion;
  if (channel !== undefined) query.channel = channel;
  const approval = approvalArg(args);
  if (approval !== undefined) query.approval = approval;
  const result = await apiFor(args).get("/api/promotion/corrections", { query });
  if (!args.json) {
    const items = result.corrections || [];
    if (!items.length) {
      io.print("No corrections.");
    } else {
      table(io, items, [
        ["ID", (item) => item.correction.id.slice(0, 8)],
        ["UNIT", (item) => item.unitId.slice(0, 8)],
        ["CHANNEL", (item) => item.channel],
        ["TITLE", (item) => item.unitTitle],
        ["COMMENT", (item) => item.correction.comment],
      ]);
    }
  }
  return result;
}

export async function correctionAdd(args, io) {
  const id = positional(args, 0, "dataops promotion correction-add <unit-id> --rejected TEXT --comment TEXT [--approved TEXT]");
  const rejectedCopy = readTextFlag(args, "rejected", "rejectedFile");
  if (!rejectedCopy) throw new UsageError("--rejected TEXT (or --rejected-file PATH) is required.");
  const comment = optionalString(args, "comment");
  if (!comment) throw new UsageError("--comment TEXT is required.");
  const approvedCopy = readTextFlag(args, "approved", "approvedFile");
  const version = versionArg(args);
  const result = await apiFor(args).post(`/api/promotion/units/${enc(id)}/corrections`, {
    rejectedCopy,
    comment,
    ...(approvedCopy !== undefined ? { approvedCopy } : {}),
    ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) {
    io.print(`Added correction ${result.correction.id} to ${result.unit.id}.`);
  }
  return result;
}

export async function correctionEdit(args, io) {
  const usage = "dataops promotion correction-edit <unit-id> <correction-id> [--rejected TEXT] [--comment TEXT] [--approved TEXT]";
  const unitId = positional(args, 0, usage);
  const correctionId = positional(args, 1, usage);
  const rejectedCopy = readTextFlag(args, "rejected", "rejectedFile");
  const comment = optionalString(args, "comment");
  const approvedCopy = readTextFlag(args, "approved", "approvedFile");
  if (rejectedCopy === undefined && comment === undefined && approvedCopy === undefined) {
    throw new UsageError("Pass at least one of --rejected, --comment, or --approved.");
  }
  const version = versionArg(args);
  const result = await apiFor(args).patch(`/api/promotion/units/${enc(unitId)}/corrections/${enc(correctionId)}`, {
    ...(rejectedCopy !== undefined ? { rejectedCopy } : {}),
    ...(comment !== undefined ? { comment } : {}),
    ...(approvedCopy !== undefined ? { approvedCopy } : {}),
    ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) {
    io.print(`Updated correction ${result.correction.id} on ${result.unit.id}.`);
  }
  return result;
}

export async function correctionDelete(args, io) {
  const usage = "dataops promotion correction-delete <unit-id> <correction-id>";
  const unitId = positional(args, 0, usage);
  const correctionId = positional(args, 1, usage);
  const version = versionArg(args);
  const query = version !== undefined ? { version: String(version) } : undefined;
  const result = await apiFor(args).delete(`/api/promotion/units/${enc(unitId)}/corrections/${enc(correctionId)}`, { query });
  if (!args.json) {
    io.print(`Deleted correction ${result.deleted} from ${result.unit.id}.`);
  }
  return result;
}

function blockquote(text) {
  return String(text || "")
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.length ? `> ${line}` : ">"))
    .join("\n");
}

function formatCorrectionsBlock(entries) {
  const lines = [
    "## Corrections / Rejected versions",
    "",
    "<!-- dataops-corrections:start -->",
  ];
  for (const entry of entries) {
    const c = entry.correction;
    const date = (c.updatedAt || c.createdAt || "").slice(0, 10);
    const approved = c.approvedCopy || entry.unitBody || "";
    lines.push(
      "",
      `### Correction ${c.id.slice(0, 8)}${date ? ` (${date})` : ""}`,
      "",
      `**What Alexey didn't like:** ${c.comment}`,
      "",
      "**Rejected / earlier copy:**",
      "",
      blockquote(c.rejectedCopy),
    );
    if (approved) {
      lines.push(
        "",
        "**Final approved version:**",
        "",
        blockquote(approved),
      );
    }
  }
  lines.push("", "<!-- dataops-corrections:end -->");
  return lines.join("\n");
}

function upsertCorrectionsSection(markdown, block) {
  const markerRe = /## Corrections \/ Rejected versions[\s\S]*?<!-- dataops-corrections:end -->/;
  if (markerRe.test(markdown)) {
    return markdown.replace(markerRe, block);
  }
  const headingRe = /^## Corrections \/ Rejected versions\b[\s\S]*?(?=^## |\Z)/m;
  if (headingRe.test(markdown)) {
    return markdown.replace(headingRe, `${block}\n\n`);
  }
  return `${markdown.replace(/\s+$/, "")}\n\n${block}\n`;
}

function formatCorrectionsIndex(grouped) {
  const lines = [
    "# Copy bank corrections",
    "",
    "Synced from DataOps (`dataops promotion copy-bank-sync`). Read these notes before drafting new posts so rejected patterns are not repeated.",
  ];
  if (!grouped.length) {
    lines.push("", "_No corrections recorded yet._");
    return `${lines.join("\n")}\n`;
  }
  for (const group of grouped) {
    lines.push(
      "",
      `## ${group.unitTitle}`,
      "",
      `- DataOps unit: ${group.unitId}`,
      `- Channel: ${group.channel}`,
      `- Occasion: ${group.occasionKey}`,
      ...(group.approvalMark ? [`- Approval: ${group.approvalMark}${group.approvedBy ? ` by ${group.approvedBy}` : ""}`] : []),
    );
    for (const entry of group.entries) {
      const c = entry.correction;
      const date = (c.updatedAt || c.createdAt || "").slice(0, 10);
      const approved = c.approvedCopy || entry.unitBody || "";
      lines.push(
        "",
        `### Correction ${c.id.slice(0, 8)}${date ? ` (${date})` : ""}`,
        "",
        `**What Alexey didn't like:** ${c.comment}`,
        "",
        "**Rejected / earlier copy:**",
        "",
        blockquote(c.rejectedCopy),
      );
      if (approved) {
        lines.push(
          "",
          "**Final approved version:**",
          "",
          blockquote(approved),
        );
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function copyBankSync(args, io) {
  const dir = optionalString(args, "dir");
  if (!dir) throw new UsageError("--dir PATH is required (e.g. context/communications/social/copy-bank).");
  const dryRun = args.dryRun === true;
  const query = {};
  const unitId = optionalString(args, "unit");
  const channel = optionalString(args, "channel");
  if (unitId !== undefined) query.unitId = unitId;
  if (channel !== undefined) query.channel = channel;
  const approval = approvalArg(args);
  if (approval !== undefined) query.approval = approval;

  const result = await apiFor(args).get("/api/promotion/corrections", { query });
  const items = result.corrections || [];

  const byUnit = new Map();
  for (const item of items) {
    if (!byUnit.has(item.unitId)) {
      byUnit.set(item.unitId, {
        unitId: item.unitId,
        unitTitle: item.unitTitle,
        occasionKey: item.occasionKey,
        channel: item.channel,
        approvalMark: item.approvalMark,
        approvedBy: item.approvedBy,
        origin: item.origin,
        entries: [],
      });
    }
    byUnit.get(item.unitId).entries.push(item);
  }
  const grouped = [...byUnit.values()].sort((a, b) => a.unitTitle.localeCompare(b.unitTitle) || a.unitId.localeCompare(b.unitId));

  const updatedFiles = [];
  if (existsSync(dir)) {
    const files = readdirSync(dir).filter((name) => name.endsWith(".md") && name !== "README.md" && name !== "corrections.md");
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const raw = readFileSync(fullPath, "utf8");
      const unitMatch = /DataOps unit:\s*([0-9a-f-]{8,})/i.exec(raw);
      const matched = unitMatch
        ? grouped.find((g) => g.unitId === unitMatch[1] || g.unitId.startsWith(unitMatch[1]))
        : grouped.find((g) => g.origin?.ref && g.origin.ref.endsWith(`/${file}`));
      if (!matched) continue;
      const next = upsertCorrectionsSection(raw, formatCorrectionsBlock(matched.entries));
      if (next !== raw) {
        if (!dryRun) writeFileSync(fullPath, next, "utf8");
        updatedFiles.push({ file: fullPath, unitId: matched.unitId, corrections: matched.entries.length });
      }
    }
  } else if (!dryRun) {
    mkdirSync(dir, { recursive: true });
  }

  const indexPath = path.join(dir, "corrections.md");
  const indexContent = formatCorrectionsIndex(grouped);
  const prevIndex = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
  const indexChanged = prevIndex !== indexContent;
  if (indexChanged && !dryRun) {
    writeFileSync(indexPath, indexContent, "utf8");
  }

  const payload = {
    dir,
    dryRun,
    totalCorrections: items.length,
    unitsWithCorrections: grouped.length,
    updatedFiles,
    indexFile: { file: indexPath, changed: indexChanged },
  };
  if (!args.json) {
    io.print(`${dryRun ? "[dry-run] " : ""}Synced ${items.length} correction(s) across ${grouped.length} unit(s) into ${dir}.`);
    for (const u of updatedFiles) io.print(`  updated ${u.file} (${u.corrections})`);
    if (indexChanged) io.print(`  ${dryRun ? "would write" : "wrote"} ${indexPath}`);
  }
  return payload;
}

const FEEDBACK_PAGE = 500;

export async function feedback(args, io) {
  let limit;
  if (args.limit !== undefined) {
    limit = Number(args.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new UsageError("--limit must be a positive integer.");
  }
  const query = {};
  for (const name of ["since", "until", "kind", "channel", "by"]) {
    const value = optionalString(args, name);
    if (value !== undefined) query[name] = value;
  }
  const api = apiFor(args);
  const entries = [];
  let cursor;
  do {
    const page = await api.get("/api/promotion/feedback", {
      query: { ...query, limit: String(Math.min(FEEDBACK_PAGE, limit === undefined ? FEEDBACK_PAGE : limit - entries.length)), ...(cursor ? { cursor } : {}) },
    });
    entries.push(...(page.entries || []));
    cursor = page.nextCursor;
  } while (cursor && (limit === undefined || entries.length < limit));
  if (args.jsonl) {
    for (const entry of entries) io.print(JSON.stringify(entry));
  } else if (!args.json) {
    table(io, entries, [
      ["AT", (item) => item.at],
      ["KIND", (item) => item.kind],
      ["BY", (item) => item.by],
      ["CHANNEL", (item) => item.channel],
      ["CAMPAIGN", (item) => item.campaign],
      ["NOTE", (item) => item.note || (item.before ? "(copy changed)" : "")],
    ], "No feedback.");
  }
  return { entries };
}

export async function create(args, io) {
  const body = unitFields(args);
  for (const [key, flag] of [["occasionKey", "--occasion"], ["channel", "--channel"], ["title", "--title"], ["plannedDate", "--date"]]) {
    if (!body[key]) throw new UsageError(`${flag} is required.`);
  }
  const result = await apiFor({ ...args, url: undefined }).post("/api/promotion/units", body);
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

async function currentVersion(api, id, args) {
  return versionArg(args) ?? (await api.get(`/api/promotion/units/${enc(id)}`)).unit.version;
}

export async function update(args, io) {
  const id = positional(args, 0, "dataops promotion update <unit-id> [fields]");
  const api = apiFor({ ...args, url: undefined });
  const patch = unitFields(args);
  if (!Object.keys(patch).length) throw new UsageError("Nothing to update.");
  const result = await api.patch(`/api/promotion/units/${enc(id)}`, { ...patch, version: await currentVersion(api, id, args) });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function remove(args, io) {
  const id = positional(args, 0, "dataops promotion delete <unit-id>");
  const api = apiFor(args);
  const result = await api.delete(`/api/promotion/units/${enc(id)}`, undefined, { query: { version: await currentVersion(api, id, args) } });
  if (!args.json) io.print("Promo unit deleted.");
  return result;
}

function decide(action) {
  return async (args, io) => {
    const id = positional(args, 0, `dataops promotion ${action} <unit-id> [--note TEXT]`);
    const api = apiFor(args);
    const approval = action === "approve" ? approvalArg(args) : undefined;
    const approvalRef = action === "approve" ? optionalString(args, "approvalRef") : undefined;
    const result = await api.post(`/api/promotion/units/${enc(id)}/${action}`, {
      version: await currentVersion(api, id, args),
      ...(optionalString(args, "note") ? { note: optionalString(args, "note") } : {}),
      ...(approval !== undefined ? { approval } : {}),
      ...(approvalRef !== undefined ? { approvalRef } : {}),
    });
    if (!args.json) fields(io, unitLine(result.unit));
    return result;
  };
}

export async function requestChangesCommand(args, io) {
  const id = positional(args, 0, "dataops promotion request-changes <unit-id> --body TEXT");
  const body = optionalString(args, "body");
  if (!body) throw new UsageError("--body TEXT is required: say what should change.");
  const api = apiFor(args);
  const result = await api.post(`/api/promotion/units/${enc(id)}/request-changes`, { version: await currentVersion(api, id, args), body });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function reopen(args, io) {
  const id = positional(args, 0, "dataops promotion reopen <unit-id>");
  const api = apiFor(args);
  const result = await api.post(`/api/promotion/units/${enc(id)}/reopen`, { version: await currentVersion(api, id, args) });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function requests(args, io) {
  const result = await apiFor(args).get("/api/promotion/requests");
  if (!args.json) {
    table(io, result.units || [], [
      ["ID", (u) => u.id],
      ["REQUESTED", (u) => u.changeRequest?.at || ""],
      ["BY", (u) => u.changeRequest?.by || ""],
      ["DATE", (u) => u.plannedDate],
      ["CHANNEL", (u) => u.channel],
      ["TITLE", (u) => u.title],
      ["REQUEST", (u) => u.changeRequest?.body || ""],
    ], "No open change requests.");
  }
  return result;
}

export async function revise(args, io) {
  const id = positional(args, 0, "dataops promotion revise <unit-id> --body-file PATH [--title T] [--note TEXT]");
  const bodyFile = optionalString(args, "bodyFile");
  if (!bodyFile) throw new UsageError("--body-file PATH is required.");
  const patch = { body: readText(bodyFile) };
  const title = optionalString(args, "title");
  if (title !== undefined) patch.title = title;
  const api = apiFor(args);
  const current = (await api.get(`/api/promotion/units/${enc(id)}`)).unit;
  if (current.status !== "changes-requested") {
    throw new UsageError(`Unit ${id} is ${current.status}, not changes-requested; use dataops promotion update to edit it.`);
  }
  const result = await api.patch(`/api/promotion/units/${enc(id)}`, { ...patch, version: current.version });
  const note = optionalString(args, "note");
  if (note) {
    const replied = await api.post(`/api/promotion/units/${enc(id)}/comments`, { body: note, version: result.unit.version });
    result.unit = replied.unit;
    result.comment = replied.comment;
  }
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function sync(args, io) {
  const api = apiFor({ ...args, url: undefined });
  const file = optionalString(args, "file");
  if (file) {
    const payload = readJson(file);
    const records = Array.isArray(payload) ? payload : payload.records;
    if (!Array.isArray(records)) throw new UsageError(`${file} must hold {"records": [...]}`);
    const result = await api.post("/api/promotion/sync", { records });
    if (!args.json) {
      table(io, result.results || [], [["#", (r) => r.index], ["OK", (r) => (r.ok ? "yes" : "no")], ["UNIT", (r) => r.unitId || ""], ["STATUS", (r) => r.status || r.code || ""], ["ERROR", (r) => r.error || ""]]);
    }
    return result;
  }
  const id = positional(args, 0, "dataops promotion sync <unit-id> [flags] | --file sync.json");
  const scheduleMode = scheduleModeArg(args);
  const hasTypefullyFlags = ["typefullyDraft", "typefullyPost", "typefullySet", "typefullyUrl"]
    .some((flag) => optionalString(args, flag) !== undefined);
  const hasExternalFlags = ["provider", "externalId", "externalUrl", "externalScheduledAt", "externalPublishedAt", "externalNote"]
    .some((flag) => optionalString(args, flag) !== undefined);
  const useExternalForPlainTimestamps = !hasTypefullyFlags && (hasExternalFlags || scheduleMode === "external");

  const typefully = {};
  const map = [
    ["typefullyDraft", "draftId"],
    ["typefullyPost", "postId"],
    ["typefullySet", "socialSetId"],
    ["typefullyUrl", "url"],
    ...(useExternalForPlainTimestamps ? [] : [["scheduledAt", "scheduledAt"], ["publishedAt", "publishedAt"]]),
  ];
  for (const [flag, key] of map) {
    const value = optionalString(args, flag);
    if (value !== undefined) typefully[key] = value;
  }
  const body = {};
  if (scheduleMode !== undefined) body.scheduleMode = scheduleMode;
  if (Object.keys(typefully).length) body.typefully = typefully;
  const externalSchedule = externalScheduleArg(args, { allowPlainTimestamps: useExternalForPlainTimestamps });
  if (externalSchedule !== undefined) body.externalSchedule = externalSchedule;
  const status = optionalString(args, "status");
  if (status !== undefined) body.status = status;
  const url = optionalString(args, "url");
  if (url !== undefined) body.externalUrl = url;
  if (!Object.keys(body).length) {
    throw new UsageError("Nothing to sync: give --status, --schedule-mode, --typefully-*, --provider/--external-* or --url.");
  }
  const version = versionArg(args);
  if (version !== undefined) body.version = version;
  const result = await api.post(`/api/promotion/units/${enc(id)}/sync`, body);
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function attach(args, io) {
  const id = positional(args, 0, "dataops promotion attach <unit-id> --occasion <key>");
  const occasionKey = optionalString(args, "occasion");
  if (!occasionKey) throw new UsageError("--occasion KEY is required.");
  const version = versionArg(args);
  const result = await apiFor(args).post(`/api/promotion/units/${enc(id)}/attach-occasion`, {
    occasionKey,
    ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function resolve(args, io) {
  const id = positional(args, 0, "dataops promotion resolve <unit-id> --resolution keep-dataops|take-typefully|unlink");
  const resolution = optionalString(args, "resolution");
  if (!resolution || !TYPEFULLY_RESOLUTIONS.has(resolution)) {
    throw new UsageError("--resolution must be one of: keep-dataops, take-typefully, unlink.");
  }
  const version = versionArg(args);
  const result = await apiFor(args).post(`/api/promotion/units/${enc(id)}/typefully/resolve`, {
    resolution,
    ...(version !== undefined ? { version } : {}),
  });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function typefullyStatus(args, io) {
  const result = await apiFor(args).get("/api/promotion/typefully/status");
  if (args.json) return result;
  const sets = normalizeSyncStates(result.sets ?? result.syncState);
  const conflicts = result.conflicts || [];
  const unassigned = result.unassigned || result.needsOccasion || [];
  if (!sets.length && !conflicts.length && !unassigned.length) {
    io.print("No Typefully sync state recorded yet.");
    return result;
  }
  if (sets.length) {
    table(io, sets, [
      ["SET", (s) => s.socialSetId || s.setId || ""],
      ["LAST SUCCESS", (s) => s.lastSuccessAt || ""],
      ["CURSOR", (s) => s.cursorUpdatedAt || ""],
      ["FAILURES", (s) => String(s.consecutiveFailures ?? 0)],
      ["NEXT RETRY", (s) => s.nextRetryAt || ""],
      ["LAST ERROR", (s) => s.lastError || ""],
    ]);
  }
  if (conflicts.length) {
    io.print(`\nConflicts (${conflicts.length}):`);
    table(io, conflicts, [
      ["ID", (u) => u.id || u.unitId || ""],
      ["DATE", (u) => u.plannedDate || ""],
      ["CHANNEL", (u) => u.channel || ""],
      ["DRAFT", (u) => u.typefully?.draftId || u.draftId || ""],
      ["SYNC STATE", (u) => u.typefully?.syncState || u.syncState || "conflict"],
      ["TITLE", (u) => u.title || ""],
    ]);
    io.print("Resolve with: dataops promotion resolve <unit-id> --resolution keep-dataops|take-typefully|unlink");
  }
  if (unassigned.length) {
    io.print(`\nUnassigned Typefully units (${unassigned.length}):`);
    table(io, unassigned, [
      ["ID", (u) => u.id || u.unitId || ""],
      ["DATE", (u) => u.plannedDate || ""],
      ["CHANNEL", (u) => u.channel || ""],
      ["DRAFT", (u) => u.typefully?.draftId || u.draftId || ""],
      ["STATUS", (u) => u.status || ""],
      ["TITLE", (u) => u.title || ""],
    ]);
    io.print("Attach with: dataops promotion attach <unit-id> --occasion <key>");
  }
  return result;
}

export async function typefullyPush(args, io) {
  const unitIds = (args._ || []).map(String);
  const result = await apiFor(args).post("/api/promotion/typefully/push", {
    dryRun: args.dryRun === true,
    ...(unitIds.length ? { unitIds } : {}),
  });
  if (args.json) return result;
  const cols = [
    ["UNIT", (u) => String(u.unitId || "").slice(0, 8)],
    ["CHANNEL", (u) => u.channel || ""],
    ["DATE", (u) => `${u.plannedDate || ""} ${u.plannedTime || ""}`.trim()],
    ["TITLE", (u) => u.title || ""],
  ];
  io.print(`${result.dryRun ? "Dry-run: would push" : "Pushed"} ${result.pushed.length}, stuck ${result.stuck.length}, skipped ${result.skipped.length}`);
  if (result.pushed.length) table(io, result.pushed, [...cols, ["DRAFT", (u) => u.draftId || ""], ["SCHEDULED AT", (u) => u.scheduledAt || ""]]);
  if (result.stuck.length) { io.print("\nStuck:"); table(io, result.stuck, [...cols, ["REASON", (u) => u.reason || ""]]); }
  if (result.skipped.length) { io.print("\nSkipped:"); table(io, result.skipped, [...cols, ["REASON", (u) => u.reason || ""]]); }
  return result;
}

export async function retroLink(args, io) {
  const apply = args.apply === true;
  const setsRaw = optionalString(args, "set");
  const socialSetIds = setsRaw ? splitList(setsRaw) : undefined;
  const result = await apiFor(args).post("/api/promotion/typefully/retro-link", {
    dryRun: !apply,
    ...(socialSetIds?.length ? { socialSetIds } : {}),
  });
  if (!args.json) {
    const c = result.counts || {};
    io.print(
      `${result.dryRun ? "Dry-run" : "Applied"} retro-link (sets: ${(result.socialSetIds || []).join(", ")}): ` +
      `${c.matched || 0} matched, ${c.alreadyManaged || 0} already managed, ` +
      `${c.ambiguous || 0} ambiguous, ${c.unmatched || 0} unmatched` +
      (result.dryRun ? "" : `, ${c.applied || 0} applied`),
    );
    if (result.matched?.length) {
      io.print("\nMatched:");
      table(io, result.matched, [
        ["SET", (m) => m.socialSetId],
        ["DRAFT", (m) => m.draftId],
        ["UNIT", (m) => m.unitId],
        ["CHANNEL", (m) => m.channel],
        ["REASON", (m) => m.reason],
        ["TITLE", (m) => m.unitTitle],
      ]);
    }
    if (result.ambiguous?.length) {
      io.print("\nAmbiguous (skipped, not guessed):");
      table(io, result.ambiguous, [
        ["SET", (a) => a.socialSetId],
        ["DRAFT", (a) => a.draftId],
        ["REASON", (a) => a.reason],
        ["CANDIDATES", (a) => (a.candidates || []).map((u) => u.unitId).join(", ")],
        ["DRAFT TITLE", (a) => a.draftTitle],
      ]);
    }
    if (result.unmatched?.length) {
      io.print("\nUnmatched:");
      table(io, result.unmatched, [
        ["SET", (u) => u.socialSetId],
        ["DRAFT", (u) => u.draftId],
        ["STATUS", (u) => u.draftStatus],
        ["REASON", (u) => u.reason],
        ["DRAFT TITLE", (u) => u.draftTitle],
      ]);
    }
  }
  return result;
}

function parseLinks(raw) {
  return splitList(raw).map((pair) => {
    const match = /^(\d+):(\S+)$/.exec(pair);
    if (!match) throw new UsageError(`--link takes DRAFT:UNIT pairs (got "${pair}").`);
    return { draftId: match[1], unitId: match[2] };
  });
}

function parseIgnores(raw, flag) {
  return splitList(raw).map((pair) => {
    const match = /^(\d+):(\d+)$/.exec(pair);
    if (!match) throw new UsageError(`${flag} takes SET:DRAFT pairs (got "${pair}").`);
    return { socialSetId: match[1], draftId: match[2] };
  });
}

function syncUnitLine(unit, score) {
  if (!unit) return "(unknown unit)";
  const when = `${unit.plannedDate}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`;
  const campaign = unit.occasionTitle && unit.occasionTitle !== unit.occasionKey ? ` · ${unit.occasionTitle}` : "";
  return `${unit.unitId}  ${unit.channel}  ${when}  ${unit.title}${campaign}${score == null ? "" : `  (${Math.round(score * 100)}% same)`}`;
}

/** Mirrors REVIEW_REASONS in backend/src/promotion/typefullyMatch.ts; the API also returns them as `reasons`. */
let REVIEW_REASON_TEXT = {};

function draftLine(draft) {
  const first = Object.values(draft.posts || {}).flat()[0] || "";
  const text = (draft.title || first.split("\n")[0] || "(empty draft)").slice(0, 90);
  const platforms = Object.keys(draft.posts || {}).filter((name) => name !== "preview").join("+") || "no platforms";
  const why = draft.reason ? ` · why: ${REVIEW_REASON_TEXT[draft.reason] || draft.reason}` : "";
  return `[${draft.socialSetId}] draft ${draft.draftId}${draft.scheduledAt ? ` · scheduled ${draft.scheduledAt}` : " · not scheduled"} · ${platforms} · ${text}${why}`;
}

async function askLine(io, question) {
  if (io.ask) return io.ask(question);
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function linkPick(api, io, pick, json) {
  const result = await api.post("/api/promotion/typefully/link", pick);
  if (!json) {
    io.print(result.alreadyLinked
      ? `Draft ${pick.draftId} was already linked to ${result.unit.id}.`
      : `Linked draft ${pick.draftId} to ${result.unit.id} (${result.unit.title}).`);
  }
  return result;
}

const ignoredPath = ({ socialSetId, draftId }) =>
  `/api/promotion/typefully/ignored/${encodeURIComponent(socialSetId)}/${encodeURIComponent(draftId)}`;

/**
 * Typefully sync: link every confident draft/post pair on its own, then list
 * (or with --pick, ask about) the rest one at a time: link the best guess,
 * pick another, or ignore a draft that is not in DataOps (remembered).
 */
export async function typefullySync(args, io) {
  const api = apiFor(args);
  const linkRaw = optionalString(args, "link");
  if (linkRaw !== undefined) {
    const links = [];
    for (const pick of parseLinks(linkRaw)) links.push(await linkPick(api, io, pick, args.json));
    return { links };
  }
  for (const [flag, method, word] of [["ignore", "put", "Ignored"], ["unignore", "delete", "Will ask about"]]) {
    const raw = optionalString(args, flag);
    if (raw === undefined) continue;
    const results = [];
    for (const item of parseIgnores(raw, `--${flag}`)) {
      results.push(await api[method](ignoredPath(item)));
      if (!args.json) io.print(`${word} Typefully draft ${item.draftId}.`);
    }
    return { results };
  }
  const setsRaw = optionalString(args, "set");
  const socialSetIds = setsRaw ? splitList(setsRaw) : undefined;
  const result = args.dryRun === true
    ? await api.get("/api/promotion/typefully/sync", { query: { set: socialSetIds?.join(",") } })
    : await api.post("/api/promotion/typefully/sync", socialSetIds?.length ? { socialSetIds } : {});
  if (args.json && args.pick !== true) return result;
  REVIEW_REASON_TEXT = result.reasons || {};
  const c = result.counts || {};
  const units = new Map((result.units || []).map((unit) => [unit.unitId, unit]));
  const auto = (result.drafts || []).filter((draft) => draft.state === "auto");
  const review = (result.drafts || []).filter((draft) => draft.state === "review");
  const importedCount = c.imported ?? (result.imported?.length || 0);
  const publishedCount = c.published ?? (result.published?.length || 0);
  const conflictCount = c.conflicts ?? (result.conflicts?.length || 0);
  const extras = [
    importedCount ? `${importedCount} imported` : "",
    publishedCount ? `${publishedCount} published` : "",
    conflictCount ? `${conflictCount} conflict${conflictCount === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  io.print(
    `Typefully sync${result.applied ? "" : " (dry run)"}: ${result.applied ? "linked" : "would link"} ${c.autoLinked || 0} ` +
    `draft${c.autoLinked === 1 ? "" : "s"} automatically · ${c.alreadyLinked || 0} already linked · ` +
    `${c.toReview || 0} to review · ${c.ignored || 0} ignored` +
    (extras.length ? ` · ${extras.join(" · ")}` : "") + ".",
  );
  if (auto.length) {
    io.print(result.applied ? "\nLinked automatically:" : "\nWould link automatically:");
    for (const draft of auto) io.print(`  ${draft.draftId} → ${syncUnitLine(units.get(draft.unitId), draft.score)}`);
  }
  if (result.imported?.length) {
    io.print(`\n${result.applied ? "Imported" : "Would import"} native Typefully drafts (${result.imported.length}):`);
    for (const item of result.imported) {
      io.print(`  [${item.socialSetId || ""}] draft ${item.draftId} → ${item.unitId || "(new)"} · ${item.title || "(untitled)"}${item.needsOccasion ? " (needs occasion)" : ""}`);
    }
  }
  if (result.published?.length) {
    io.print(`\n${result.applied ? "Marked published" : "Would mark published"} from Typefully (${result.published.length}):`);
    for (const item of result.published) {
      io.print(`  ${item.draftId} → ${item.unitId}${item.publishedAt ? ` · published ${item.publishedAt}` : ""}${item.url ? ` · ${item.url}` : ""}`);
    }
  }
  if (result.conflicts?.length) {
    io.print(`\nConflicts (${result.conflicts.length}):`);
    for (const item of result.conflicts) {
      io.print(`  ${item.unitId} (draft ${item.draftId}) · ${item.message || item.reason || "both sides changed"}`);
      io.print(`    resolve: dataops promotion resolve ${item.unitId} --resolution keep-dataops|take-typefully|unlink`);
    }
  }
  const syncStates = normalizeSyncStates(result.syncState);
  if (syncStates.length) {
    io.print("\nTypefully sync freshness:");
    for (const s of syncStates) {
      const parts = [
        s.lastSuccessAt && `last ok ${s.lastSuccessAt}`,
        s.cursorUpdatedAt && `cursor ${s.cursorUpdatedAt}`,
        s.consecutiveFailures ? `${s.consecutiveFailures} failure${s.consecutiveFailures === 1 ? "" : "s"}` : "",
        s.nextRetryAt && `next retry ${s.nextRetryAt}`,
        s.lastError && `error: ${s.lastError}`,
      ].filter(Boolean);
      io.print(`  [${s.socialSetId || s.setId || ""}] ${parts.join(" · ") || "never synced"}`);
    }
  }
  for (const item of result.skipped || []) io.print(`Skipped draft ${item.draftId}: ${REVIEW_REASON_TEXT[item.reason] || item.reason}; run again.`);
  const drifted = (result.drafts || []).filter((draft) => draft.drift && !["in_sync", "external"].includes(draft.drift.state));
  if (drifted.length) io.print("\nLinked drafts that changed in Typefully:");
  for (const draft of drifted) {
    const { state, platforms = [], message } = draft.drift;
    const what = state === "typefully_edited" ? `${platforms.join(", ")} ${result.applied ? "brought in" : "would come in"}` : message || state;
    io.print(`  ${draft.draftId} → ${syncUnitLine(units.get(draft.unitId))} · ${what}`);
  }
  if (result.missing?.length) io.print(`${result.missing.length} linked draft${result.missing.length === 1 ? " is" : "s are"} gone from Typefully.`);
  const picked = [];
  // Drafts with a guess are asked one at a time; the rest (no likely post, or a
  // leftover copy of a linked post) are one question.
  const guessed = review.filter((draft) => draft.unitId);
  const rest = review.filter((draft) => !draft.unitId);
  if (guessed.length) io.print("\nTo review:");
  for (const [index, draft] of guessed.entries()) {
    io.print(`\n${index + 1} of ${guessed.length}  ${draftLine(draft)}`);
    const choices = [draft.unitId, ...(draft.alternatives || []).map((item) => item.unitId)];
    const scores = [draft.score, ...(draft.alternatives || []).map((item) => item.score)];
    choices.forEach((unitId, i) => io.print(`  ${i + 1}) ${syncUnitLine(units.get(unitId), scores[i])}`));
    if (args.pick === true) {
      const answer = String(await askLine(io, `Same post: 1-${choices.length}, i = not in DataOps (ignore), Enter = skip: `)).trim().toLowerCase();
      if (answer === "i") {
        await api.put(ignoredPath(draft));
        io.print(`Ignored draft ${draft.draftId}.`);
      } else if (/^\d+$/.test(answer) && choices[Number(answer) - 1]) {
        picked.push(await linkPick(api, io, { draftId: draft.draftId, unitId: choices[Number(answer) - 1], socialSetId: draft.socialSetId }, false));
      }
    } else {
      io.print(`  link:   dataops promotion typefully-sync --link ${draft.draftId}:${choices[0]}`);
      io.print(`  ignore: dataops promotion typefully-sync --ignore ${draft.socialSetId}:${draft.draftId}`);
    }
  }
  if (rest.length) {
    io.print(`\n${rest.length} draft${rest.length === 1 ? "" : "s"} without a likely post here:`);
    for (const draft of rest) {
      const twin = draft.duplicateOf ? units.get(draft.duplicateOf) : null;
      io.print(`  ${draftLine(draft)}${twin ? ` · leftover copy of "${twin.title}"` : ""}`);
    }
    const all = rest.map((draft) => `${draft.socialSetId}:${draft.draftId}`).join(",");
    if (args.pick === true) {
      const answer = String(await askLine(io, `Ignore all ${rest.length} (not in DataOps)? y/N: `)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") {
        for (const draft of rest) await api.put(ignoredPath(draft));
        io.print(`Ignored ${rest.length} draft${rest.length === 1 ? "" : "s"}.`);
      }
    } else {
      io.print(`  ignore all: dataops promotion typefully-sync --ignore ${all}`);
    }
  }
  return args.pick === true ? { ...result, picked } : result;
}

export async function copy(args, io) {
  const to = optionalString(args, "to");
  if (!to) throw new UsageError("--to KEY is required.");
  const units = optionalString(args, "units");
  const from = optionalString(args, "from");
  if (!units === !from) throw new UsageError("Give either --units ID,ID or --from KEY.");
  const body = { toOccasion: to, ...(units ? { unitIds: splitList(units) } : { fromOccasion: from }), ...(args.keepDates === true ? { keepDates: true } : {}) };
  const result = await apiFor(args).post("/api/promotion/units/copy", body);
  if (!args.json) table(io, result.created || [], unitColumns, "Nothing copied.");
  return result;
}

export async function occasion(args, io) {
  const key = positional(args, 0, "dataops promotion occasion <key> [fields]");
  const body = {};
  const map = [["title", "title"], ["date", "date"], ["kind", "kind"], ["card", "cardId"], ["notes", "notes"]];
  for (const [flag, field] of map) {
    const value = optionalString(args, flag);
    if (value !== undefined) body[field] = value;
  }
  const notNeeded = optionalString(args, "notNeeded");
  if (notNeeded !== undefined && args.required === true) throw new UsageError("Use --not-needed REASON or --required, not both.");
  if (notNeeded !== undefined) Object.assign(body, { promotion: "not-needed", notNeededReason: notNeeded });
  if (args.required === true) body.promotion = "required";
  const result = await apiFor(args).put(`/api/promotion/occasions/${enc(key)}`, body);
  if (!args.json) fields(io, Object.entries(result.occasion));
  return result;
}

export async function applyPlaybook(args, io) {
  const key = optionalString(args, "occasion");
  const playbookId = optionalString(args, "playbook");
  if (!key || !playbookId) throw new UsageError("--occasion KEY and --playbook ID are required.");
  const result = await apiFor(args).post(`/api/promotion/occasions/${enc(key)}/apply-playbook`, { playbookId });
  if (!args.json) table(io, result.created || [], unitColumns, `Nothing new: steps already planned (${(result.skipped || []).join(", ")}).`);
  return result;
}

export async function playbooks(args, io) {
  const result = await apiFor(args).get("/api/promotion/playbooks");
  if (!args.json) table(io, result.playbooks || [], [["ID", (p) => p.id], ["NAME", (p) => p.name], ["STEPS", (p) => p.steps.length], ["SOURCE", (p) => p.sourceRef || ""]], "No playbooks.");
  return result;
}

export async function playbook(args, io) {
  const id = positional(args, 0, "dataops promotion playbook <id> --file playbook.json");
  const file = optionalString(args, "file");
  const api = apiFor(args);
  if (!file) {
    const result = await api.get(`/api/promotion/playbooks/${enc(id)}`);
    if (!args.json) table(io, result.playbook.steps, [["KEY", (s) => s.key], ["OFFSET", (s) => s.offsetDays], ["CHANNEL", (s) => s.channel], ["TITLE", (s) => s.title], ["COPY", (s) => s.copyRef || ""]]);
    return result;
  }
  const result = await api.put(`/api/promotion/playbooks/${enc(id)}`, readJson(file));
  if (!args.json) io.print(`Playbook ${result.playbook.id} saved (version ${result.playbook.version}, ${result.playbook.steps.length} steps).`);
  return result;
}

const HEADER_KEYS = {
  occasion: "occasion",
  info_occasion: "occasion",
  event: "occasion",
  occasion_key: "occasionKey",
  key: "occasionKey",
  card: "card",
  card_id: "card",
  occasion_date: "occasionDate",
  event_date: "occasionDate",
  kind: "kind",
  date: "plannedDate",
  planned_date: "plannedDate",
  publish_date: "plannedDate",
  time: "plannedTime",
  channel: "channel",
  title: "title",
  unit: "title",
  angle: "title",
  status: "status",
  origin: "origin",
  ref: "ref",
  copy_bank: "ref",
  template: "ref",
  typefully_draft: "draftId",
  typefully_draft_id: "draftId",
  typefully_post: "postId",
  typefully_post_id: "postId",
  scheduled_at: "scheduledAt",
  covers: "covers",
  url: "url",
  link: "url",
  body: "body",
  text: "body",
};

function cells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/**
 * Turn the first Markdown table with occasion, date, channel and title
 * columns into an import payload. Occasions named by card id use the Card;
 * any other occasion name becomes a standalone occasion (dated by an
 * occasion date column, else by its latest unit).
 */
export function inventoryFromMarkdown(markdown) {
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!lines[index].trim().startsWith("|") || !/^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) continue;
    const headers = cells(lines[index]).map((header) => HEADER_KEYS[header.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")] || null);
    const has = (name) => headers.includes(name);
    if (!(has("occasion") || has("occasionKey") || has("card")) || !has("plannedDate") || !has("channel") || !has("title")) continue;
    const occasions = new Map();
    const units = [];
    for (let row = index + 2; row < lines.length && lines[row].trim().startsWith("|"); row += 1) {
      const values = cells(lines[row]);
      const record = {};
      headers.forEach((header, column) => {
        if (header && values[column] !== undefined && values[column] !== "" && values[column] !== "-") record[header] = values[column];
      });
      if (!record.title) continue;
      const unit = { channel: record.channel, title: record.title, plannedDate: record.plannedDate };
      if (record.plannedTime) unit.plannedTime = record.plannedTime;
      if (record.status) unit.status = record.status.toLowerCase();
      if (record.covers) unit.covers = splitList(record.covers);
      if (record.scheduledAt) unit.scheduledAt = record.scheduledAt;
      if (record.body) unit.body = record.body.replace(/<br\s*\/?>/gi, "\n");
      if (record.origin || record.ref) unit.origin = { type: (record.origin || "custom").toLowerCase(), ...(record.ref ? { ref: record.ref } : {}) };
      if (record.draftId || record.postId) unit.typefully = { ...(record.draftId ? { draftId: record.draftId } : {}), ...(record.postId ? { postId: record.postId } : {}), ...(record.url ? { url: record.url } : {}) };
      else if (record.url) unit.externalUrl = record.url;
      const keyed = record.occasionKey || (record.card ? `card:${record.card}` : /^(card|podcast-episode|standalone):/.test(record.occasion || "") ? record.occasion : null);
      if (keyed) {
        unit.occasionKey = keyed;
      } else {
        const ref = record.occasion;
        const known = occasions.get(ref) || { ref, title: ref, kind: record.kind || "launch", date: record.occasionDate || "" };
        if (!known.date || (!record.occasionDate && unit.plannedDate > known.date)) known.date = record.occasionDate || unit.plannedDate;
        occasions.set(ref, known);
        unit.occasionRef = ref;
      }
      units.push(unit);
    }
    return { occasions: [...occasions.values()], units };
  }
  throw new UsageError("No Markdown table with occasion, date, channel and title columns was found.");
}

export async function importInventory(args, io) {
  const file = optionalString(args, "file") ?? (args._[0] ? String(args._[0]) : undefined);
  if (!file) throw new UsageError("--file PATH is required.");
  const payload = /\.md$/i.test(file) ? inventoryFromMarkdown(readText(file)) : readJson(file);
  const result = await apiFor(args).post("/api/promotion/import", { ...payload, dryRun: args.dryRun === true });
  if (!args.json) {
    io.print(`${result.dryRun ? "Dry run: would import" : "Imported"} ${result.occasions} occasions and ${result.units} units.`);
    if (result.dryRun) {
      result.preview.occasions.forEach((row, index) => {
        io.print(`Occasion ${index + 1}: ${row.action} ${row.key} ${[row.date, row.kind, row.title].filter(Boolean).join(" ")}`.trimEnd());
      });
      result.preview.units.forEach((row, index) => {
        io.print(`Unit ${index + 1}: ${[row.plannedDate, row.plannedTime, row.channel, row.status, row.title].filter(Boolean).join(" ")} (${row.occasionKey})`);
        if (row.covers?.length) io.print(`  Covers: ${row.covers.join(", ")}`);
        if (row.blockedBy) io.print(`  Blocked by: ${row.blockedBy}`);
        if (row.typefully?.draftId) io.print(`  Typefully draft: ${row.typefully.draftId}`);
        if (row.typefully?.scheduledAt) io.print(`  Scheduled at: ${row.typefully.scheduledAt}`);
      });
    }
  }
  return result;
}

const EMAIL_CHANNELS = new Set([
  "alexey-substack",
  "dtc-newsletter",
  "maven-broadcast",
  "aishl-newsletter",
  "email",
]);

/** Deterministic SHA-256 digest matching backend copyTextHash(unit). */
export function copyTextHash(unit) {
  const normalized = `${String(unit?.title || "").trim()}\n\n${String(unit?.body || "").trim()}`;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** Exact draft text passed to slop-detect: subject+body for email, body for social/other. */
export function scoreTextForUnit(unit) {
  const body = String(unit?.body || "").trim();
  if (!body) return "";
  if (EMAIL_CHANNELS.has(unit?.channel)) {
    const title = String(unit?.title || "").trim();
    return title ? `${title}\n\n${body}` : body;
  }
  return body;
}

/** Detect Russian/mixed Cyrillic text so the English-only model does not gate it. */
export function isNonEnglishText(text) {
  const value = String(text || "");
  const cyrillic = (value.match(/[\u0400-\u04FF]/g) || []).length;
  if (cyrillic === 0) return false;
  const letters = (value.match(/\p{L}/gu) || []).length;
  return cyrillic >= 20 || (letters > 0 && cyrillic / letters >= 0.1);
}

export function formatFlaggedPhrases(hardTells, softTells) {
  const phrases = [];
  for (const [label, count] of Object.entries(hardTells || {})) {
    if (count > 0) phrases.push(`${label} ×${count}`);
  }
  for (const [label, count] of Object.entries(softTells || {})) {
    if (count > 0) phrases.push(`${label} ×${count}`);
  }
  return phrases;
}

/**
 * How to launch slop-detect: `{ command, args, env }` for spawnSync.
 * Precedence: --slop-detect, SLOP_DETECT_BIN, then the installed detector.
 * The installed detector is the venv python plus slop_detect.py on Windows
 * (the extensionless Bash wrapper in ~/.local/bin cannot be spawned there)
 * and that wrapper on every other platform.
 */
export function resolveSlopDetectLauncher(explicit, { platform = process.platform, home = homedir(), env = process.env, exists = existsSync } = {}) {
  if (explicit) return { command: explicit, args: [], env: {} };
  if (env.SLOP_DETECT_BIN) return { command: env.SLOP_DETECT_BIN, args: [], env: {} };
  if (platform === "win32") {
    const root = path.win32.join(home, ".local", "share", "slop-detect");
    const python = path.win32.join(root, "venv", "Scripts", "python.exe");
    const script = path.win32.join(root, "slop_detect.py");
    if (exists(python) && exists(script)) {
      return { command: python, args: [script], env: { SLOP_DETECT_MODEL_DIR: path.win32.join(root, "model") } };
    }
  }
  const local = path.join(home, ".local", "bin", "slop-detect");
  if (exists(local)) return { command: local, args: [], env: {} };
  return { command: "slop-detect", args: [], env: {} };
}

function runSlopDetect(items, { launcher, threshold }) {
  const dir = mkdtempSync(path.join(tmpdir(), "dataops-slop-"));
  try {
    const files = items.map((item, index) => {
      const file = path.join(dir, `${index}.txt`);
      writeFileSync(file, item.text, "utf8");
      return file;
    });
    const cliArgs = [...launcher.args, "--json"];
    if (threshold !== undefined) cliArgs.push("--threshold", String(threshold));
    cliArgs.push(...files);
    const proc = spawnSync(launcher.command, cliArgs, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, ...launcher.env },
    });
    if (proc.error) {
      if (proc.error.code === "ENOENT") {
        throw new UsageError(`slop-detect binary not found at "${launcher.command}". Install bots-management tools/slop-detect or pass --slop-detect PATH.`);
      }
      throw new UsageError(`Failed to run slop-detect: ${proc.error.message}`);
    }
    if (proc.status !== 0 && proc.status !== 1) {
      const detail = (proc.stderr || proc.stdout || "").trim() || `exit code ${proc.status}`;
      throw new UsageError(`slop-detect failed: ${detail}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(proc.stdout);
    } catch (error) {
      throw new UsageError(`slop-detect returned invalid JSON: ${error.message}`);
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length !== items.length) {
      throw new UsageError(`slop-detect returned ${list.length} result(s) for ${items.length} draft(s).`);
    }
    return list;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function score(args, io) {
  const id = args._[0] ? String(args._[0]) : undefined;
  const pending = args.pending === true;
  if (Boolean(id) === pending) {
    throw new UsageError("Give either <unit-id> or --pending (not both).");
  }
  let threshold;
  if (args.threshold !== undefined) {
    threshold = Number(args.threshold);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new UsageError("--threshold must be a number in (0, 1].");
    }
  }
  const dryRun = args.dryRun === true;
  const staleOnly = args.staleOnly === true;
  const launcher = resolveSlopDetectLauncher(optionalString(args, "slopDetect"));
  const api = apiFor(args);

  let targets;
  if (id) {
    const res = await api.get(`/api/promotion/units/${enc(id)}`);
    targets = [res.unit];
  } else {
    const res = await api.get("/api/promotion/units", { query: { status: "draft" } });
    targets = (res.units || []).filter((u) => !staleOnly || !u.slopScore || u.slopScore.stale);
  }

  const toScore = [];
  const results = [];
  for (const unit of targets) {
    const text = scoreTextForUnit(unit);
    if (!text) {
      results.push({ unitId: unit.id, title: unit.title, skipped: true, reason: "no-copy" });
      continue;
    }
    if (isNonEnglishText(text)) {
      results.push({ unitId: unit.id, title: unit.title, skipped: true, reason: "non-english" });
      continue;
    }
    toScore.push({ unit, text });
  }

  if (toScore.length) {
    const rawScores = runSlopDetect(toScore, { launcher, threshold });
    for (let i = 0; i < toScore.length; i += 1) {
      const { unit } = toScore[i];
      const raw = rawScores[i];
      const flaggedPhrases = formatFlaggedPhrases(raw.hard_tells, raw.soft_tells);
      const payload = {
        version: unit.version,
        score: raw.score,
        meanScore: raw.mean_score,
        band: raw.band,
        threshold: raw.threshold,
        pass: raw.pass,
        hardTells: raw.hard_tells,
        softTells: raw.soft_tells,
        flaggedPhrases,
        textHash: copyTextHash(unit),
      };
      if (dryRun) {
        results.push({ unitId: unit.id, title: unit.title, dryRun: true, slopScore: payload });
      } else {
        const saved = await api.post(`/api/promotion/units/${enc(unit.id)}/slop-score`, payload);
        results.push({ unitId: unit.id, title: unit.title, unit: saved.unit, slopScore: saved.unit.slopScore });
      }
    }
  }

  if (!args.json) {
    if (id) {
      const item = results[0];
      if (item.skipped) {
        io.print(`Skipped ${item.unitId} (${item.reason}).`);
      } else {
        const s = item.slopScore;
        fields(io, [
          ["id", item.unitId],
          ["title", item.title],
          ["score", `${Number(s.score).toFixed(3)} (${s.pass ? "pass" : "fail"}, threshold ${s.threshold})`],
          ["band", s.band],
          ["flagged", s.flaggedPhrases?.length ? s.flaggedPhrases.join(", ") : "none"],
          ["scored at", s.scoredAt || (dryRun ? "(dry-run)" : "")],
        ]);
      }
    } else {
      table(io, results, [
        ["ID", (r) => r.unitId],
        ["SCORE", (r) => (r.skipped ? "-" : Number(r.slopScore.score).toFixed(3))],
        ["GATE", (r) => (r.skipped ? `skip:${r.reason}` : r.slopScore.pass ? "pass" : "fail")],
        ["BAND", (r) => (r.skipped ? "" : r.slopScore.band || "")],
        ["FLAGGED", (r) => (r.skipped ? "" : (r.slopScore.flaggedPhrases || []).join(", "))],
        ["TITLE", (r) => r.title],
      ], "No pending drafts to score.");
    }
  }

  if (id) return results[0];
  return {
    scored: results.filter((r) => !r.skipped).length,
    skipped: results.filter((r) => r.skipped).length,
    results,
  };
}

export const commands = {
  plan,
  gaps,
  queue,
  units,
  channels,
  show,
  attach,
  resolve,
  restore,
  "attach-video": attachVideoCommand,
  "upload-image": uploadImageCommand,
  "attach-image": attachImageCommand,
  "replace-image": replaceImageCommand,
  "remove-image": removeImageCommand,
  "mark-published": markPublished,
  create,
  update,
  delete: remove,
  approve: decide("approve"),
  reject: decide("reject"),
  "request-changes": requestChangesCommand,
  reopen,
  requests,
  revise,
  comment,
  comments,
  corrections,
  "correction-add": correctionAdd,
  "correction-edit": correctionEdit,
  "correction-delete": correctionDelete,
  "copy-bank-sync": copyBankSync,
  feedback,
  score,
  sync,
  "retro-link": retroLink,
  "typefully-status": typefullyStatus,
  "typefully-push": typefullyPush,
  "typefully-sync": typefullySync,
  copy,
  occasion,
  "apply-playbook": applyPlaybook,
  playbooks,
  playbook,
  import: importInventory,
};
