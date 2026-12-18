import { formatEditedTimestamp, formatIssueDate, formatUtcMinute } from "../../core/dates.js";
import { escapeHtml } from "../../core/html.js";
import { opensInNewTab } from "../../core/links.js";
import { namedLink, recordLayout } from "../../core/record.js";
import { taskTitleParts } from "../../core/task-display.js";
import { attachSlotControls, issueSlotsMarkup, issueStatsSummaryMarkup } from "../planning-newsletter-slots.js";

// The head of the Card record (context, state, Stage and the More menu), its
// next step, its description, and the sections that describe the Card's
// issue, documents and guest invitation.
export const cardDescriptionClampLimit = 450;

// Template display names ride with the runtime template listing, not the
// Card payload. One cached fetch per Template keeps the detail panel honest
// without refetching on every open.
const templateLinkCache = new Map();

/**
 * The Card's template, as the first part of the record's context line: its
 * name is the link to the Template (Templates list, that template open).
 */
export function renderCardTemplateLink(
  { navigateCanonicalWorkspace, request, workApiUrl },
  templateId,
) {
  const link = document.createElement("button");
  link.type = "button";
  link.className = "card-template-link";
  const fill = (cached) => {
    link.textContent = cached?.name || "Template";
  };
  fill(templateLinkCache.get(templateId));
  link.title = "View template in Templates";
  link.addEventListener("click", () =>
    navigateCanonicalWorkspace("/templates", { templateId }),
  );
  if (!templateLinkCache.has(templateId)) {
    request(workApiUrl(`/api/templates/${encodeURIComponent(templateId)}`)).then(
      (payload) => {
        const template = payload?.template || payload || {};
        templateLinkCache.set(templateId, {
          name: String(template.name || template.title || "Template"),
        });
        if (link.isConnected) fill(templateLinkCache.get(templateId));
      },
      () => {},
    );
  }
  return link;
}

const newsletterIssueCache = new Map();
const newsletterIssueFreshMs = 30_000;

export function renderCardNewsletterIssue(
  { request, workApiUrl, reload },
  card,
) {
  const section = document.createElement("div");
  section.className = "workflow-detail-section card-newsletter-slot";
  section.dataset.cardNewsletterIssue = "";

  let shownIssues = [];
  const slotError = document.createElement("p");
  slotError.className = "card-newsletter-slot__error";
  slotError.setAttribute("role", "alert");
  attachSlotControls(section, {
    findIssue: (id) => shownIssues.find((issue) => issue.id === id),
    request,
    workApiUrl,
    onChanged: async () => {
      newsletterIssueCache.delete(card.id);
      await reload?.();
    },
    onError: (message) => {
      slotError.textContent = message;
      section.append(slotError);
    },
  });

  const fill = (issues) => {
    shownIssues = issues;
    section.replaceChildren();
    section.hidden = issues.length === 0;
    if (!issues.length) return;
    const label = document.createElement("div");
    label.className = "task-history-label";
    label.textContent = "Newsletter issue";
    section.append(label);
    for (const issue of issues) {
      const row = document.createElement("p");
      row.className = "card-newsletter-slot__row";
      const link = document.createElement("a");
      link.href = `/newsletter/${encodeURIComponent(issue.id)}`;
      link.textContent = `${issue.label || "Newsletter issue"} · ${formatIssueDate(issue.publicationDate || "", { weekday: "short" })}`;
      opensInNewTab(link);
      const status = document.createElement("span");
      status.className = "card-newsletter-slot__status";
      status.textContent = String(issue.status || "").replaceAll("-", " ");
      row.append(link, status);
      const anchor = String(card.anchorDate || "").slice(0, 10);
      if (anchor && issue.publicationDate && anchor !== issue.publicationDate) {
        const warning = document.createElement("span");
        warning.className = "dk-badge dk-badge--warning";
        warning.dataset.cardDateMismatch = "";
        warning.textContent = "Card date differs from the issue; the issue's date wins";
        row.append(warning);
      }
      section.append(row);
      const slots = document.createElement("div");
      slots.innerHTML = `${issueSlotsMarkup(issue, escapeHtml)}${issueStatsSummaryMarkup(issue, escapeHtml)}`;
      section.append(...slots.children);
    }
  };
  const cached = newsletterIssueCache.get(card.id);
  fill(cached?.issues || []);
  if (cached && Date.now() - cached.at < newsletterIssueFreshMs) return section;
  request(workApiUrl(`/api/newsletter-issues?cardId=${encodeURIComponent(card.id)}`)).then(
    (payload) => {
      const issues = Array.isArray(payload?.items) ? payload.items : [];
      newsletterIssueCache.set(card.id, { issues, at: Date.now() });
      fill(issues);
    },
    // A failed load is not "no issue": say so instead of hiding the section.
    (error) => {
      section.hidden = false;
      slotError.textContent = `Could not load the newsletter issue: ${error?.message || "request failed"}`;
      section.append(slotError);
    },
  );
  return section;
}

// Public page and fallback name for each event or sponsorship document type.
const DOC_KINDS = {
  workshop: { path: "workshop-docs", label: "Workshop materials" },
  webinar: { path: "webinar-docs", label: "Speaker materials" },
  podcast: { path: "podcast-docs", label: "Guest materials" },
};

const LEGACY_PODCAST_TEMPLATES = new Set([
  "podcast-episode-brief",
  "podcast-guest-research",
  "podcast-run-sheet",
]);

const EVENT_CARD_TYPES = new Set(["podcast", "webinar", "workshop"]);

export function isEventCard(card) {
  const type = String(card?.templateDefinitionSnapshot?.type || card?.templateType || "").toLowerCase();
  if (EVENT_CARD_TYPES.has(type)) return true;
  const docs = Array.isArray(card?.sponsorDocs) ? card.sponsorDocs : [];
  return docs.some((d) => {
    const t = String(d?.template || "");
    return EVENT_CARD_TYPES.has(t) || t.startsWith("podcast-");
  });
}

export function visibleCardDocs(card) {
  const raw = Array.isArray(card?.sponsorDocs) ? card.sponsorDocs : [];
  const eventCard = isEventCard(card);
  return raw.filter((doc) => {
    const tpl = String(doc?.template || "");
    if (LEGACY_PODCAST_TEMPLATES.has(tpl)) return false;
    if (eventCard && tpl.startsWith("newsletter-")) return false;
    return true;
  });
}

/** The document's kind in words ("Guest materials"), for a summary line. */
export function cardDocLabel(doc) {
  return doc.title || doc.sponsorName || docKind(doc).label;
}

function docKind(doc) {
  const tpl = String(doc.template || "");
  if (tpl.startsWith("podcast-")) return DOC_KINDS.podcast;
  return DOC_KINDS[tpl] || { path: "sponsor-docs", label: "Sponsor document" };
}

export function renderCardSponsorDocsSection(card) {
  const docs = visibleCardDocs(card);
  if (!docs.length) return null;
  const section = document.createElement("div");
  section.className = "task-history workflow-detail-section card-sponsor-docs-section";
  section.dataset.cardSponsorDocs = "";

  const allGuestMaterials = docs.every((doc) => String(doc.template || "") === "podcast");
  const heading = document.createElement("div");
  heading.className = "task-history-label";
  if (docs.every((doc) => doc.template === "workshop")) {
    heading.textContent = "Workshop materials";
  } else if (docs.every((doc) => doc.template === "webinar")) {
    heading.textContent = "Speaker materials";
  } else if (allGuestMaterials) {
    heading.textContent = "Guest materials";
  } else {
    heading.textContent = docs.length === 1 ? "Sponsorship document" : "Sponsorship documents";
  }
  section.append(heading);

  const list = document.createElement("div");
  list.className = "task-history-list";
  for (const doc of docs) {
    const item = document.createElement("div");
    item.className = "task-history-event card-sponsor-doc-row";
    item.dataset.sponsorDocId = doc.id;

    const topRow = document.createElement("div");
    topRow.className = "card-newsletter-slot__row";

    const openLink = document.createElement("a");
    openLink.href = `/${docKind(doc).path}/${encodeURIComponent(doc.id)}`;
    openLink.textContent = doc.title || doc.sponsorName || docKind(doc).label;
    opensInNewTab(openLink);

    const statusBadge = document.createElement("span");
    const isSubmitted = doc.status === "submitted";
    statusBadge.className = isSubmitted ? "dk-badge dk-badge--success" : "dk-badge";
    statusBadge.dataset.sponsorDocStatus = doc.status;
    statusBadge.textContent = isSubmitted ? "Submitted / Ready" : "Draft";

    const exportLink = document.createElement("a");
    exportLink.href = `/api/sponsor-docs/${encodeURIComponent(doc.id)}/export?format=markdown`;
    exportLink.className = "task-instruction-doc-link";
    exportLink.textContent = "Markdown export";
    opensInNewTab(exportLink);

    topRow.append(openLink, statusBadge, exportLink);

    const metaLine = document.createElement("small");
    metaLine.className = "card-checklist-note";
    metaLine.dataset.sponsorDocEdited = "";
    const editedTime = formatEditedTimestamp(doc.lastEditedAt);
    const editedBy = doc.lastEditedBy || "staff";
    metaLine.textContent = editedTime
      ? `Last edited ${editedTime} by ${editedBy}`
      : "Not edited yet";

    item.append(topRow, metaLine);
    list.append(item);
  }
  section.append(list);
  return section;
}

// Migration provenance and legacy Overview docs / Links TODO boilerplate are
// import bookkeeping, not operator content — keep them out of the rendered
// Card detail since links and process references are structured fields.
export function displayCardDescription(value) {
  return String(value ?? "")
    .replace(/\s*Migration provenance:[\s\S]*$/, "")
    .replace(/(?:^|\n)\s*Overview docs:\s*[\s\S]*$/i, "")
    .replace(/(?:^|\n)\s*Links:\s*(?:-|\n\s*-)[\s\S]*$/i, "")
    .trim();
}

const cardLinkPattern = /\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/;
const cardLinkPatternGlobal = /\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;

function appendInlineLinks(lineEl, lineContent) {
  let lastIndex = 0;
  cardLinkPatternGlobal.lastIndex = 0;
  let match;
  while ((match = cardLinkPatternGlobal.exec(lineContent)) !== null) {
    if (match.index > lastIndex) {
      appendBreakableText(lineEl, lineContent.slice(lastIndex, match.index));
    }
    const label = match[1];
    const rawUrl = match[2];
    const cleanUrl = rawUrl.replace(/[\s"'\u200c\u200b]+$/, "").replace(/^["']/, "").trim();
    const a = document.createElement("a");
    a.className = "card-inline-link";
    a.setAttribute("href", cleanUrl);
    appendBreakableText(a, label);
    opensInNewTab(a);
    lineEl.append(a);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < lineContent.length) {
    appendBreakableText(lineEl, lineContent.slice(lastIndex));
  }
}

export function renderFormattedDescription(container, description) {
  if (!cardLinkPattern.test(description)) {
    const p = document.createElement("p");
    p.className = "workflow-description-text";
    appendBreakableText(p, description);
    container.append(p);
    return;
  }

  const lines = description.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed && i > 0 && !lines[i - 1].trim()) continue;
    if (!/^[-*]\s+/.test(trimmed) && trimmed.includes(":-") && cardLinkPattern.test(trimmed)) {
      // Template-generated "Label:- item - item" dump: split into a
      // subheading plus bulleted items with real links. A "Label:" trailing
      // a link ("[Newsletter](url) Links:") starts its own segment, and
      // "Label:- item" normalizes to a heading plus items.
      const pieces = trimmed.split(/(?<=\) )(?=[A-Z][a-z]+:)/);
      for (const piece of pieces) {
        const normalized = piece.replaceAll(":- ", ": - ");
        for (const segment of normalized.split(" - ")) {
          const text = segment.trim();
          if (!text) continue;
          if (text.endsWith(":")) {
            const heading = document.createElement("div");
            heading.className = "workflow-description-subtitle";
            appendBreakableText(heading, text);
            container.append(heading);
            continue;
          }
          const bullet = document.createElement("div");
          bullet.className = "workflow-description-bullet";
          appendInlineLinks(bullet, text);
          if (bullet.textContent || bullet.children.length > 0) {
            container.append(bullet);
          }
        }
      }
      continue;
    }
    const isBullet = /^[-*]\s+/.test(trimmed);
    const lineContent = isBullet ? trimmed.replace(/^[-*]\s+/, "") : rawLine;
    const lineEl = document.createElement(isBullet ? "div" : "p");
    lineEl.className = isBullet ? "workflow-description-bullet" : "workflow-description-text";
    appendInlineLinks(lineEl, lineContent);
    if (lineEl.textContent || lineEl.children.length > 0) {
      container.append(lineEl);
    }
  }
}

// Keep long operator-provided values breakable in the narrow Card modal
// without changing the value that is saved or the accessible text.
export function appendBreakableText(element, value) {
  const text = String(value ?? "");
  if (text.length <= 40) {
    element.textContent = text;
    return;
  }
  let chunk = "";
  let nonSpaceCount = 0;
  for (const character of text) {
    chunk += character;
    if (/\s/.test(character)) {
      nonSpaceCount = 0;
    } else {
      nonSpaceCount++;
    }
    if (/[/?#&=._:-]/.test(character) || nonSpaceCount >= 24) {
      element.append(document.createTextNode(chunk));
      element.append(document.createElement("wbr"));
      chunk = "";
      nonSpaceCount = 0;
    }
  }
  if (chunk) element.append(document.createTextNode(chunk));
}

/** People on the Card, or its sponsor: the second part of the context line. */
function cardByline(card, workCardSubtitle) {
  return typeof workCardSubtitle === "function" ? workCardSubtitle(card) : "";
}

/**
 * The Card record's head (dakit record detail): template and people as the
 * context line, the date and issue as plain facts, one badge for the
 * lifecycle state and one for overdue work, then the Stage control and the
 * More menu. Park, the sponsored mark and Delete each have one control, in
 * the menu; Delete is last, in danger text, and admin-only.
 */
export function createCardHead(context) {
  const {
    card,
    cardAnchorTone,
    deleteCardPanel,
    detail,
    formatCardAnchorLabel,
    getCurrentOperator,
    isArchivedWorkCard,
    isParkedWorkCard,
    labelizeWorkValue,
    navigateCanonicalWorkspace,
    parkCardPanel,
    progress,
    request,
    resumeCardPanel,
    state,
    today,
    updateCardSponsored,
    updateCardStage,
    workApiUrl,
    workCardIssueNumber,
    workCardSubtitle,
  } = context;
  const archived = isArchivedWorkCard(card);
  const parked = !archived && isParkedWorkCard?.(card) === true;
  const mutationBusy =
    detail.activeCardMutationBusy ||
    detail.activeTaskMutationBusy ||
    detail.activeCardTemplateBusy;

  const byline = cardByline(card, workCardSubtitle);
  const contextLine = [renderCardTemplateLink({ navigateCanonicalWorkspace, request, workApiUrl }, card.templateId)];
  if (byline) {
    const people = document.createElement("span");
    people.className = "card-record-byline";
    people.title = byline;
    appendBreakableText(people, byline);
    contextLine.push(" · ", people);
  }

  const anchorDate = String(card.anchorDate || "").slice(0, 10);
  const facts = [{
    text: anchorDate ? formatCardAnchorLabel(card.anchorDate, today) : "Date TBD",
    attrs: {
      "data-anchor-date": anchorDate,
      "data-anchor-tone": anchorDate ? cardAnchorTone(card.anchorDate, today) || "upcoming" : "upcoming",
      "aria-label": anchorDate ? `Card date ${card.anchorDate}` : "Card date to be decided",
    },
  }];
  const issueNumber = typeof workCardIssueNumber === "function"
    ? workCardIssueNumber(card)
    : (card.issueNumber ? String(card.issueNumber) : "");
  if (issueNumber) facts.push({ text: `#${issueNumber}`, data: true, title: `Issue #${issueNumber}` });
  if (card.sponsored === true) facts.push({ text: "Sponsored", attrs: { "data-card-sponsored-flag": "true" } });

  const status = [];
  if (archived) status.push({ label: "Completed", tone: "success", attrs: { "data-card-status": "completed" } });
  if (parked) status.push({ label: "Parked", tone: "info", attrs: { "data-card-status": "parked" } });
  if (Number(progress.overdue) > 0) {
    status.push({ label: `${progress.overdue} overdue`, tone: "danger", attrs: { "data-card-overdue": String(progress.overdue) } });
  }
  if (archived) {
    const actor = state.workSnapshot.usersById?.get(card.completedBy);
    facts.push({
      text: `${formatUtcMinute(card.completedAt)} · ${actor?.name || card.completedBy} · from ${labelizeWorkValue(card.activeStageBeforeCompletion)}`,
      attrs: { "data-card-completion": "" },
    });
  }

  const controls = [];
  if (!archived) {
    const stageLabel = document.createElement("label");
    stageLabel.className = "card-stage-field";
    const stageText = document.createElement("span");
    stageText.textContent = "Stage";
    const stageSelect = document.createElement("select");
    stageSelect.className = "dk-select card-stage-select";
    const displayedStage = detail.activeCardPanelDraft?.kind === "stage"
      ? detail.activeCardPanelDraft.payload.stage
      : card.stage;
    for (const stage of ["preparation", "announced", "after-event"]) {
      const opt = document.createElement("option");
      opt.value = stage;
      opt.textContent = labelizeWorkValue(stage);
      if (displayedStage === stage) opt.selected = true;
      stageSelect.append(opt);
    }
    stageSelect.disabled = mutationBusy;
    stageSelect.addEventListener("change", () => updateCardStage(card.id, stageSelect.value));
    stageLabel.append(stageText, stageSelect);
    controls.push(stageLabel);
  }

  const secondary = [];
  const more = [];
  if (parked) {
    secondary.push({
      label: detail.activeCardPanelDraft?.kind === "resume" ? "Resuming…" : "Resume",
      disabled: mutationBusy,
      onClick: () => resumeCardPanel?.(card.id),
      attrs: { "data-card-resume": "" },
    });
  }
  if (!archived && typeof updateCardSponsored === "function") {
    const sponsored = card.sponsored === true;
    more.push({
      label: sponsored ? "Remove sponsored mark" : "Mark sponsored",
      title: "Sponsorship is a deal flag on the Card; it never changes the event format or its documents",
      disabled: mutationBusy,
      onClick: () => updateCardSponsored(card.id, !sponsored),
      attrs: { "data-card-sponsored-toggle": sponsored ? "on" : "off" },
    });
  }
  if (!archived && !parked) {
    more.push({
      label: detail.activeCardPanelDraft?.kind === "park" ? "Parking…" : "Park card",
      title: "Move to the parked Archive category",
      disabled: mutationBusy,
      onClick: () => parkCardPanel?.(card.id),
      attrs: { "data-card-park": "" },
    });
  }
  const operator = deleteCardPanel && getCurrentOperator ? getCurrentOperator() : null;
  const mayDelete = Boolean(deleteCardPanel && getCurrentOperator) && (!operator || operator.role === "admin");
  let head;
  if (mayDelete) {
    more.push({
      label: "Delete card…",
      danger: true,
      disabled: mutationBusy,
      onClick: () => deleteCardPanel(card.id, head.querySelector(".dk-record__more-trigger")),
      attrs: { "data-card-delete": "" },
    });
  }
  head = recordLayout.head({
    className: "card-record-head",
    context: contextLine,
    status,
    facts,
    controls,
    secondary,
    more,
    moreLabel: "More card actions",
  });
  if (mayDelete && !operator) revealDeleteForAdmin(head, getCurrentOperator);
  return head;
}

// Deleting a Card is admin-only. The signed-in operator loads
// asynchronously, so an unknown role starts hidden (the common member case
// never flashes the item) and reveals for an admin.
function revealDeleteForAdmin(head, getCurrentOperator) {
  const item = head.querySelector("[data-card-delete]");
  if (!item) return;
  const wrap = head.querySelector(".dk-record__more");
  const onlyItem = item.parentElement?.children.length === 1;
  item.hidden = true;
  if (onlyItem && wrap) wrap.hidden = true;
  let checks = 0;
  const timer = setInterval(() => {
    checks += 1;
    const operator = getCurrentOperator();
    if (operator?.role === "admin") {
      item.hidden = false;
      if (wrap) wrap.hidden = false;
    } else if (operator) {
      item.remove();
      if (onlyItem && wrap) wrap.remove();
    }
    if (operator || !head.isConnected || checks > 120) clearInterval(timer);
  }, 250);
  timer?.unref?.();
}

/**
 * The Card's next step, said once: the next open Task, when it is due and
 * who has it, and the one control that opens it. A Card whose Tasks are all
 * resolved says so in the same place.
 */
export function createCardNext(context) {
  const { card, formatCardAnchorLabel, isArchivedWorkCard, openTaskPanel, progress, state, today, workTaskTitle } = context;
  if (isArchivedWorkCard(card) || !(progress.total > 0)) return null;
  const task = progress.nextDueTask;
  if (!task) {
    const idle = recordLayout.next({ text: "No open tasks", idle: true });
    idle.dataset.cardNext = "";
    return idle;
  }
  const title = taskTitleParts(workTaskTitle(task), task?.tags).title;
  const date = String(task.date || "").slice(0, 10);
  const owner = task.assigneeId ? state.workSnapshot.usersById?.get(task.assigneeId)?.name : "";
  const due = date ? `${date < today ? "Was due" : "Due"} ${formatCardAnchorLabel(date, today)}` : "";
  const next = recordLayout.next({
    text: title,
    meta: [due, owner].filter(Boolean).join(" · "),
    action: {
      label: "Open task",
      variant: "primary",
      onClick: () => openTaskPanel?.(task.id),
      attrs: { "data-card-next-open": task.id },
    },
  });
  next.dataset.cardNext = task.id;
  return next;
}

/** The Card's description, for the About disclosure. Null when it has none. */
export function createCardAbout(card) {
  const description = displayCardDescription(card.description);
  if (!description) return null;
  const descSection = document.createElement("div");
  descSection.className = "workflow-description-section";
  const descRow = document.createElement("div");
  descRow.className = "workflow-description";
  renderFormattedDescription(descRow, description);
  descSection.append(descRow);
  if (description.length > cardDescriptionClampLimit) {
    descRow.classList.add("is-clamped");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "workflow-description-toggle";
    toggle.textContent = "Show more";
    toggle.addEventListener("click", () => {
      const clamped = descRow.classList.toggle("is-clamped");
      toggle.textContent = clamped ? "Show more" : "Show less";
    });
    descSection.append(toggle);
  }
  return descSection;
}


// Delivery receipts are evidence: a queued job or a sent status without its
// provider receipt must never be presented as an invitation delivered.
/** The invitation's state in a few words, for the closed disclosure row. */
export function guestInvitationLabel(intake) {
  if (!intake) return "";
  const sent = intake.status === "sent" && Boolean(intake.messageId);
  if (sent) return "Sent";
  return intake.status === "skipped" ? "Not sent"
    : intake.status === "paused" ? "Paused"
    : intake.status === "cancelled" ? "Cancelled"
    : intake.status === "contact-pending" ? "Guest contact details needed"
    : intake.status === "failed" ? "Could not be sent" : "Preparing";
}

const berlinTime = (value, options) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? String(value)
    : `${new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "Europe/Berlin" }).format(parsed)} (Berlin)`;
};

export function renderCardGuestInvitation(
  { request, workApiUrl, reload, watch = true, schedule = setTimeout, cancel = clearTimeout, onChange },
  card,
) {
  const intake = card?.guestIntake;
  if (!intake) return null;
  const section = document.createElement("section");
  section.className = "card-guest-invitation";
  section.dataset.guestInvitation = "";
  section.dataset.invitationStatus = guestInvitationLabel(intake);
  const sent = intake.status === "sent" && Boolean(intake.messageId);
  const sentAt = sent && intake.sentAt ? document.createElement("span") : null;
  if (sentAt) {
    sentAt.dataset.invitationSentAt = "";
    sentAt.textContent = berlinTime(intake.sentAt, { dateStyle: "medium", timeStyle: "short" });
  }
  section.append(recordLayout.facts([
    ["Guest", intake.recipient || ""],
    ["Proposed time", intake.startIso ? berlinTime(intake.startIso, { dateStyle: "full", timeStyle: "short" }) : ""],
    ["Sent", sentAt],
    ["Email", sent
      ? namedLink("Sent invitation", `https://mail.google.com/mail/u/orin@datatalks.club/#all/${encodeURIComponent(intake.messageId)}`)
      : null],
  ]));
  if (intake.status === "failed" || intake.status === "contact-pending") {
    if (intake.error) {
      const message = document.createElement("p");
      message.textContent = typeof intake.error === "string" ? intake.error : intake.error.message || "Check the linked task for details.";
      section.append(message);
    }
    if (intake.taskId) {
      const task = document.createElement("a");
      task.href = `/tasks?taskId=${encodeURIComponent(intake.taskId)}`;
      task.textContent = "Open invitation task";
      section.append(task);
    }
  }
  if (intake.status === "skipped") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "task-action-btn";
    button.textContent = "Send invitation";
    const feedback = document.createElement("p");
    feedback.setAttribute("role", "status");
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      feedback.textContent = "Preparing invitation…";
      try {
        await request(workApiUrl(`/api/cards/${encodeURIComponent(card.id)}/guest-intake/send`), { method: "POST", body: "{}" });
        button.remove();
        section.dataset.invitationStatus = "Preparing";
        onChange?.("Preparing");
        feedback.textContent = "";
        await reload?.();
      } catch (error) {
        feedback.textContent = `Could not prepare invitation: ${error.message || "request failed"}`;
        button.disabled = false;
      }
    });
    section.append(button, feedback);
  }
  const needsRefresh = value => ["queued", "preparing"].includes(value?.guestIntake?.status)
    || (value?.guestIntake?.status === "paused" && value.status === "active");
  if (watch && needsRefresh(card)) {
    let timer;
    let attempts = 0;
    let stopped = false;
    let observer;
    const stop = () => { stopped = true; if (timer) cancel(timer); observer?.disconnect(); };
    const poll = async () => {
      if (stopped || !section.isConnected || ++attempts > 40) { stop(); return; }
      try {
        const payload = await request(workApiUrl(`/api/cards/${encodeURIComponent(card.id)}`));
        if (stopped || !section.isConnected) { stop(); return; }
        const next = payload?.card || payload;
        if (next?.guestIntake) {
          const receipt = renderCardGuestInvitation({ request, workApiUrl, reload, watch: false }, next);
          section.replaceChildren(...receipt.childNodes);
          section.dataset.invitationStatus = receipt.dataset.invitationStatus;
          onChange?.(receipt.dataset.invitationStatus);
          if (!needsRefresh(next)) { stop(); return; }
        }
      } catch { /* Retain the last actual receipt and try within the bounded window. */ }
      if (!stopped) { timer = schedule(poll, 3000); timer?.unref?.(); }
    };
    timer = schedule(poll, 3000);
    timer?.unref?.();
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(() => { if (!section.isConnected) stop(); });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }
  return section;
}
