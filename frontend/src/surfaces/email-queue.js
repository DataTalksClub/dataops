// The queue groups outgoing email by Berlin send date. The detail presents
// the exact reviewed envelope and message, with delivery metadata available
// on demand. Individual and batch approvals carry the matching review token.
import {
  EMAIL_QUEUE_PATH, STATUS_FILTERS, allTags, approvePayload, batchNotice, batchOutcome, canApprove, canDecide, chunks, clockText, dayLabel, emailPath,
  filterItems, groupByDay, hasEnvelope, nextSend, normalizeItem, normalizeQueue, pruneSelection, recipientsLine, relatedLinks, revisionOf, sendHourText,
  statusInfo, subtitleText, taskPath, toOf,
} from "./email-queue-model.js";
import { apiFailure } from "./api-failure.js";
import { escapeHtml } from "../core/html.js";
import { renderMail, postStage } from "./promotion-preview.js";
import { createMoreMenu } from "./promotion-mobile.js";
import { SPLIT_BACK_ICON } from "./split-back-icon.js";

const QUEUE_API = "/api/email-queue";
const itemUrl = (id) => `${QUEUE_API}/items/${encodeURIComponent(id)}`;
// The copy in memory is fetched again when it is older than this.
const STALE_MS = 30000;
const WRITE = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
// What the bar says under an email that needs nothing more.
const NOTED = {
  sent: "Sent. Nothing left to do.",
  replied: "The recipient replied.",
  rejected: "Rejected. Nothing left to do.",
  bounced: "Bounced: the address did not take it.",
};
// Why an email waits when the queue did not number its revision.
const NO_REVISION = "The queue did not say which revision this is, so no decision can be made on it yet.";
// Why a review that answered does not let an approval through.
const NO_ENVELOPE = "The exact copy came back without its envelope, so it cannot be approved from here.";

export function createEmailQueueSurface(context) {
  const { documentList, documentRef = globalThis.document, getActiveWorkspaceRoute, navigateCanonicalWorkspace, request, setRouteTitle, workApiUrl } = context;
  let generation = 0;
  let reviewGeneration = 0;
  let queue = normalizeQueue(null);
  let loadedAt = 0;
  // The tab the items in memory were loaded for.
  let loadedFor = "";
  // The open email when its tab's list did not bring it: kept apart from the list.
  let extra = null;
  // The id of the email being read on its own, while that read is in flight.
  let itemRead = "";
  let loading = false;
  let loadError = "";
  // { id, error }: the email in the URL that the queue could not produce.
  let missing = null;
  // Batch selection: id -> revision.
  let selection = new Map();
  // id -> { revision, contentHash, token, content }: the exact copy the review endpoint presented.
  let reviews = new Map();
  // { id, revision, loading, error }: the review in flight or failed for the focused email.
  let reviewState = null;
  // { tone, text }: how the last action ended. It stays until the next one.
  let notice = null;
  let actionError = "";
  let busy = false;
  let form = "";
  let state = { item: "", status: "review", tag: "", q: "" };

  function h(tag, className = "", ...children) {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false || child === "") continue;
      node.append(typeof child === "object" ? child : documentRef.createTextNode(String(child)));
    }
    return node;
  }
  // A line of facts that reads with a middot between its parts: "Today · 2026-12-04 · 09:00 Berlin".
  const inline = (...parts) => {
    const node = h("span", "eq-inline");
    parts.filter((part) => part !== null && part !== undefined && part !== false && part !== "")
      .forEach((part, index) => node.append(...(index ? [" · "] : []), part));
    return node;
  };
  const badge = (info) => h("span", `dk-badge${info.tone ? ` dk-badge--${info.tone}` : ""}`, info.label);

  const chip = (text) => h("span", "dk-chip", text);
  const when = (iso, label) => Object.assign(h("time", "", label), { dateTime: iso });
  const button = (kind, label, onClick, attrs = {}) => {
    const node = h("button", `dk-button${kind === "secondary" ? " dk-button--secondary" : kind === "danger" ? " dk-button--danger" : " dk-button--primary"}`, label);
    node.type = "button";
    node.disabled = busy;
    Object.assign(node.dataset, attrs);
    node.addEventListener("click", onClick);
    return node;
  };

  // An in-app link: plain clicks navigate in place, modified clicks keep the
  // browser default (new tab).
  function link(href, ...children) {
    const anchor = h("a", "eq-link", ...children);
    anchor.href = href;
    anchor.addEventListener("click", (event) => {
      if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const url = new URL(href, "http://portal.local");
      navigateCanonicalWorkspace(url.pathname, Object.fromEntries(url.searchParams));
    });
    return anchor;
  }
  // A link the backend sent: one of ours navigates in place, anything else opens in a new tab.
  const linkOf = (target) => (target.href.startsWith("/")
    ? link(target.href, target.label)
    : Object.assign(h("a", "eq-link", target.label), { href: target.href, rel: "noreferrer", target: "_blank" }));

  function go(patch) {
    const next = { ...state, ...patch };
    // A new filter or search is a new question: the last result no longer belongs to it.
    if (next.status !== state.status || next.tag !== state.tag || next.q !== state.q || next.campaign !== state.campaign) notice = null;
    const params = {};
    if (next.item) params.item = next.item;
    if (next.status !== (next.campaign ? "all" : "review")) params.status = next.status;
    if (next.tag) params.tag = next.tag;
    if (next.q) params.q = next.q;
    if (next.campaign) params.campaign = next.campaign;

    navigateCanonicalWorkspace(EMAIL_QUEUE_PATH, params);
  }

  // The tab (status and campaign) the items in memory were loaded for.
  const tabKey = () => `${state.status}|${state.campaign}`;
  const inMemory = (id) => queue.items.find((i) => i.id === id) || (extra?.id === id ? extra : null);
  const current = () => inMemory(state.item);

  // A callout: each of its lines sits on its own in the body, and its buttons come after.
  function callout(tone, lines, actions = []) {
    // A line of text is wrapped, so every line is an element of its own in the body's grid.
    const body = lines.filter(Boolean).map((line) => (typeof line === "string" ? h("span", "", line) : line));
    const node = h("div", `dk-callout dk-callout--${tone}`, h("div", "dk-callout__body", body));
    if (tone === "danger" || tone === "warning") node.setAttribute("role", "alert");
    if (actions.filter(Boolean).length) node.append(h("div", "dk-callout__actions", actions.filter(Boolean)));
    return node;
  }

  // ── Data ───────────────────────────────────────────────────────────────
  // The tab decides what the server sends; the tag and the search narrow it here.
  async function load(mine) {
    loading = true;
    loadError = "";
    let fresh = false;
    try {
      queue = normalizeQueue(await request(workApiUrl(QUEUE_API, { status: state.status, ...(state.campaign ? { campaignId: state.campaign } : {}) })));
      selection = pruneSelection(selection, queue.items);
      if (extra && queue.items.some((i) => i.id === extra.id)) extra = null;
      loadedAt = Date.now();
      loadedFor = tabKey();
      fresh = true;
    } catch (caught) {
      if (mine === generation) loadError = apiFailure(caught, "The email queue did not load").message;
    }
    loading = false;
    return fresh && mine === generation;
  }

  // The exact copy an approval is bound to. Only a custom email waiting on a
  // person needs it; its Approve stays disabled until this has loaded, and
  // only whole: a copy that comes without its envelope is treated as none.
  async function loadReview(item, mine) {
    const at = ++reviewGeneration;
    reviewState = { id: item.id, revision: item.revision, loading: true, error: "" };
    paint();
    try {
      const result = await request(workApiUrl(`${itemUrl(item.id)}/review`));
      if (mine !== generation || at !== reviewGeneration) return;
      const review = reviewOf(result, item);
      if (!hasEnvelope(review)) reviewState = { ...reviewState, loading: false, error: NO_ENVELOPE };
      else {
        reviews.set(item.id, review);
        reviewState = { ...reviewState, loading: false };
        // The queue in memory is behind what the review presented: catch up.
        if (!matches(inMemory(item.id), review)) {
          loading = true;
          paint();
          extra = null;
          await load(mine);
          if (mine === generation && state.item === item.id && !current()) await ensureItem(item.id, mine);
        }
      }
    } catch (caught) {
      if (mine !== generation || at !== reviewGeneration) return;
      reviewState = { ...reviewState, loading: false, error: apiFailure(caught, "The exact version did not load").message };
    }
    if (mine === generation) paint();
  }

  /** A review read, as the desk keeps it. Its revision is the one it presented, else the row's. */
  const reviewOf = (result, item) => ({
    revision: revisionOf(result?.revision) ?? item.revision,
    contentHash: String(result?.contentHash || ""),
    token: String(result?.reviewToken || ""),
    content: result?.content || null,
  });

  // A link can open an email the tab's list did not bring.
  async function ensureItem(id, mine) {
    itemRead = id;
    try {
      const result = await request(workApiUrl(itemUrl(id)));
      if (mine !== generation) return;
      if (result?.item && !queue.items.some((i) => i.id === id)) extra = normalizeItem(result.item);
    } catch (caught) {
      if (mine === generation) missing = { id, error: apiFailure(caught, "It may have been removed.").message };
    }
    if (mine !== generation) return;
    itemRead = "";
    paint();
  }

  /** A review belongs to a row when it is of the same content: by hash when both carry one, else by revision. */
  const matches = (item, review) => !!item && !!review?.content
    && (review.contentHash && item.contentHash ? review.contentHash === item.contentHash : canDecide(item) && review.revision === item.revision);

  /** The email as shown: the queue's row, with the content of its review when one was presented. */
  function presented(item) {
    const review = reviews.get(item.id);
    if (!matches(item, review)) return item;

    const content = review.content;
    return {
      ...item,
      revision: review.revision ?? item.revision,
      from: String(content.from ?? item.from),
      recipients: toOf(content),
      cc: Array.isArray(content.cc) ? content.cc.map(String) : item.cc,
      bcc: Array.isArray(content.bcc) ? content.bcc.map(String) : item.bcc,
      replyTo: String(content.replyTo ?? item.replyTo ?? ""),
      subject: String(content.subject ?? item.subject),
      text: String(content.text ?? item.text),
      html: String(content.html ?? item.html),
    };
  }

  /** The review of the copy on screen: loaded, in flight, or failed. */
  function reviewFor(shown) {
    if (matches(shown, reviews.get(shown.id))) return { ...reviews.get(shown.id), loading: false, error: "" };
    if (reviewState?.id === shown.id) return reviewState;
    return { loading: true, error: "", token: "", content: null };
  }

  // Refusals that mean the email moved on since the desk looked at it.
  const MOVED_ON = new Set(["revision_conflict", "version_conflict", "not_approvable", "not_allowed", "not_retryable"]);

  /** Run one mutation, then reload. An email that moved on underneath is shown as it stands, and said so. */
  async function act(path, body, onDone) {
    const mine = generation;
    busy = true;
    actionError = "";
    form = "";
    notice = null;
    paint();
    let result;
    try {
      result = await request(workApiUrl(path), WRITE(body));
    } catch (caught) {
      const failure = apiFailure(caught, "The action failed.");
      busy = false;
      if (mine !== generation) return null;
      if (MOVED_ON.has(failure.code)) {
        // What was reviewed may be out of date: drop it, show the newest, and present that.
        reviews = new Map();
        reviewState = null;
        extra = null;
        await load(mine);
        if (mine !== generation) return null;
        if (state.item && !current()) await ensureItem(state.item, mine);
        actionError = failure.code === "revision_conflict"
          ? "This email changed while it was open. The newest revision is shown: look at it once more, then decide."
          : "This email changed while it was open. It is shown as it stands now.";
      } else if (failure.code === "review_required") {
        // The token was not one this account was shown: present the copy again.
        reviews.delete(state.item);
        reviewState = null;
        actionError = "This copy was not reviewed from this account. Look at it once more, then approve.";
      } else {
        // The server says why in so many words: who may approve, why an address may not be mailed.
        actionError = failure.message;
      }
      paint();
      // An email still waiting needs its new exact copy before it can be approved.
      const item = current();
      if (item && canApprove(item) && !reviewFor(presented(item)).content) await loadReview(item, mine);
      return null;
    }

    busy = false;
    await load(mine);
    if (mine !== generation) return null;
    onDone?.(result);
    if (mine === generation) paint();
    return result;
  }

  /** After a decision the desk moves on to the next email waiting, as the Content queue does. */
  function moveOn(id) {
    const rows = visible();
    const at = rows.findIndex((row) => row.id === id);
    const next = [...rows.slice(at + 1), ...rows.slice(0, Math.max(at, 0))].find((row) => row.id !== id && canApprove(row));
    go({ item: next ? next.id : "" });
  }

  // The address names the search "q"; the filter calls it "query".
  const visible = () => filterItems(queue.items, { ...state, query: state.q });

  // "It leaves on <day>." from the item as the server has it after an approval.
  // The list in memory is one tab's, and an approved email has just left that tab.
  const decided = (raw) => {
    const { sendDate } = normalizeItem(raw);
    return sendDate ? ` It leaves on ${dayLabel(sendDate, queue.pacing.today)}.` : "";
  };

  // ── List ───────────────────────────────────────────────────────────────
  function row(item) {
    const waiting = item.status === "pending-approval";
    // The row marks what differs from its tab: a governed email among the ones to review, a hand-approved one elsewhere.
    const differs = state.status === "review" ? item.basis === "governed" : item.basis === "custom";
    const anchor = h("a", "dk-split__item eq-row__body");
    anchor.href = emailPath(item.id);
    if (item.id === state.item) anchor.setAttribute("aria-current", "true");
    anchor.addEventListener("click", (event) => {
      if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      go({ item: item.id });
    });
    anchor.append(
      h("span", "dk-split__name", item.subject || "(no subject)"),
      h("span", "dk-split__meta",
        h("span", "eq-row__to", item.recipients.length ? `To ${recipientsLine(item)}` : "No recipients"),
        state.status === "review" && waiting ? null : badge(statusInfo(item.status)),
        differs ? chip(item.basis === "governed" ? "Governed" : "Custom") : null,
        item.rollovers ? h("span", "", item.rollovers === 1 ? "rolled over once" : `rolled over ${item.rollovers} times`) : null));
    const li = h("li", "eq-row", anchor);
    li.dataset.itemId = item.id;
    // Only an email whose revision the queue numbered can be ticked: a tick is that revision.
    if (canApprove(item) && canDecide(item)) {
      const box = h("input", "eq-check");
      box.type = "checkbox";
      box.checked = selection.has(item.id);
      box.setAttribute("aria-label", `Select ${item.subject || "this email"} to approve with others`);
      box.addEventListener("click", (event) => event.stopPropagation());
      box.addEventListener("change", () => {
        if (box.checked) selection.set(item.id, item.revision);
        else selection.delete(item.id);
        paint();
      });
      li.prepend(box);
    }
    return li;
  }

  function listPane() {
    const rows = visible();
    // The items in memory are another tab's until this tab's have loaded.
    const otherTab = loadedFor !== tabKey();
    const pane = h("section", "dk-split__list eq-list");
    const head = h("header", "dk-split__head", h("h2", "dk-split__title", "Emails"),
      loadedAt && !otherTab ? h("span", "dk-split__count", String(rows.length)) : null);
    // One campaign's emails: the way out is on the spot, not in a tab.
    if (state.campaign) {
      const all = button("secondary", "Show all emails", () => go({ campaign: "" }));
      all.classList.add("dk-button--sm");
      head.append(h("span", "eq-filter", "One campaign's emails"), all);
    }
    pane.append(head);

    const scroll = h("div", "dk-split__scroll");
    if (notice) scroll.append(callout(notice.tone, [notice.text]));
    const first = !loadedAt;
    if (loadError && !first) {
      // Partial: what loaded stays, with its age named.
      scroll.append(callout("warning", [`The queue did not refresh, so this is how it stood at ${clockText(new Date(loadedAt).toISOString())}.`], [retryButton()]));
    } else if (loadError) {
      scroll.append(callout("danger", [loadError], [retryButton()]));
    } else if (!rows.length && (first || otherTab)) {
      scroll.append(h("p", "eq-note", "Loading emails…"));
    } else if (!rows.length) {
      scroll.append(h("div", "dk-empty", h("p", "dk-empty__title", "Nothing here"),
        h("p", "dk-empty__desc", state.status === "review" ? "No email is waiting for approval." : "No email matches these filters.")));
    }
    // The rows go with whatever was said above: a warning about a refresh does not take them away.
    if (rows.length) {
      for (const group of groupByDay(rows, queue.pacing)) {
        const list = h("ul", "dk-split__items");
        for (const item of group.items) list.append(row(item));
        scroll.append(h("section", "eq-group", h("h3", "eq-day",
          h("span", "eq-day__label", group.key ? when(group.key, group.label) : group.label),
          group.slots ? h("span", "eq-day__slots", ` · ${group.slots}`) : null), list));
      }
    }
    pane.append(scroll);
    if (selection.size) pane.append(batchBar());
    return pane;
  }

  const retryButton = () => {
    const node = button("secondary", "Retry", () => void renderEmailQueueSurface({ refetch: true }));
    node.classList.add("dk-button--sm");
    return node;
  };

  function batchBar() {
    const count = selection.size;
    const bar = h("div", "dk-split__foot eq-foot eq-foot--batch");
    if (actionError) bar.append(h("p", "eq-foot__error", actionError));
    bar.append(
      h("span", "eq-foot__note", busy && !actionError ? "Checking the selected emails…" : count === 1 ? "1 selected" : `${count} selected`),
      button("primary", count === 1 ? "Approve 1 selected" : `Approve ${count} selected`, () => void approveBatch(), { action: "approve-batch" }),
      button("secondary", "Clear", () => { selection = new Map(); actionError = ""; paint(); }));
    return bar;
  }

  /**
   * Approve the ticked emails, each at the revision that was ticked. The server
   * takes an approval only with the token of the review that presented exactly
   * that revision, so the reviews the desk still lacks are read first. An email
   * that changed since it was ticked is left out and named.
   */
  async function approveBatch() {
    const mine = generation;
    const picked = [...selection].map(([id, revision]) => ({ item: queue.items.find((i) => i.id === id), revision })).filter((p) => p.item);
    busy = true;
    actionError = "";
    paint();
    const entries = [];
    const refused = [];
    await Promise.all(picked.map(async ({ item, revision }) => {
      const known = reviewFor(item);
      if (known.token && known.revision === revision) { entries.push({ id: item.id, revision, reviewToken: known.token }); return; }
      try {
        const review = reviewOf(await request(workApiUrl(`${itemUrl(item.id)}/review`)), item);
        if (review.revision !== revision) { refused.push({ id: item.id, code: "revision_conflict" }); return; }
        // Without a token or without its envelope, the copy was not really presented.
        if (!review.token || !hasEnvelope(review)) { refused.push({ id: item.id, code: "review_required" }); return; }
        reviews.set(item.id, review);
        entries.push({ id: item.id, revision, reviewToken: review.token });
      } catch (caught) {
        const failure = apiFailure(caught, "The exact version did not load.");
        refused.push({ id: item.id, code: failure.code, message: failure.message });
      }
    }));
    const answers = [];
    for (const part of chunks(entries)) {
      try {
        answers.push(await request(workApiUrl(`${QUEUE_API}/approve-batch`), WRITE(approvePayload(part))));
      } catch (caught) {
        // A batch with a refusal in it answers 409 with the same shape as a clean one.
        const body = caught?.payload;
        if (Array.isArray(body?.failed)) answers.push(body);
        else {
          const failure = apiFailure(caught, "The emails were not approved.");
          refused.push(...part.map(({ id }) => ({ id, code: failure.code, message: failure.message })));
        }
      }
    }
    busy = false;
    if (mine !== generation) return;
    notice = batchNotice(batchOutcome([...answers, { approved: [], failed: refused }]), queue.items);
    selection = new Map();
    await load(mine);
    if (mine === generation) paint();
  }

  // ── Detail ─────────────────────────────────────────────────────────────
  // What happened to it, above the envelope. Each line is one element, so the
  // times stay machine-readable and nothing runs into the line before it.
  function outcome(item) {
    const stamp = (iso) => when(iso, clockText(iso));
    const { hold, rejection, changeRequest, failure } = item;
    if (item.status === "sending") return callout("warning", ["Sending now. The receipt appears here once the provider has taken it."]);
    if (item.status === "unknown") {
      return callout("warning", ["Send unconfirmed: the provider did not say whether it went. Check the Sent folder before sending it again."]);
    }
    if (item.status === "blocked") {
      return callout("danger", [h("span", "dk-callout__title", "Blocked: a send rule stopped this email."), failure?.message || failure?.reason || "No reason was given."]);
    }
    if (item.status === "held") {
      return callout("warning", ["On hold. It goes out on the next open day once it is released.", hold?.reason, hold?.at ? stamp(hold.at) : null]);
    }
    if (item.status === "rejected") {
      return callout("info", ["Rejected. It will not be sent.", rejection?.note, rejection?.at ? stamp(rejection.at) : null]);
    }
    if (item.status === "changes-requested") {
      return callout("info", ["Changes requested. It comes back for approval once they are made.", changeRequest?.note, changeRequest?.at ? stamp(changeRequest.at) : null]);
    }
    if (failure) {
      const tries = item.attempts ? `Tried ${item.attempts === 1 ? "once" : `${item.attempts} times`}.` : null;
      return callout("danger", [h("span", "dk-callout__title", "Send failed"), failure.message || failure.reason || "No reason was given.", tries,
        failure.at ? h("span", "", "Last try ", stamp(failure.at), ".") : null,
        item.nextAttemptAt ? h("span", "", "Next try ", stamp(item.nextAttemptAt), ".") : null]);
    }
    if (item.status === "replied") {
      return callout("success", [h("span", "dk-callout__title", "Replied"), item.reply?.snippet || "The recipient wrote back.", item.reply?.at ? stamp(item.reply.at) : null]);
    }
    if (item.receipt) {
      // The provider's message id, without its brackets and domain, cut to its first 8 characters.
      const id = String(item.receipt.messageId || "").replace(/[<>]/g, "").split("@")[0].slice(0, 8);
      return callout("info", [h("span", "dk-callout__title", "Sent"),
        h("span", "", item.receipt.sentAt ? stamp(item.receipt.sentAt) : "Handed to the provider", `.${id ? ` Provider message ${id}.` : ""}`)]);
    }
    return null;
  }

  function deliveryDetails(item) {
    const dl = h("dl", "dk-dl dk-dl--divided");
    const add = (term, ...value) => dl.append(h("dt", "", term), h("dd", "", ...value));
    const today = queue.pacing.today;
    add("Revision", h("span", "dk-mono", canDecide(item) ? `r${item.revision}` : "–"),
      !canDecide(item) ? h("span", "dk-dl__note", "Not given by the queue")
        : item.updatedAt ? h("span", "dk-dl__note", "Changed ", when(item.updatedAt, clockText(item.updatedAt))) : null);
    add("Basis", item.basisLabel, item.template?.sectionHeading
      ? h("span", "dk-dl__note", `${item.template.sectionHeading}, revision ${item.template.revision}`) : null);
    add("Status", badge(statusInfo(item.status)));
    if (item.sendDate) {
      const hour = sendHourText(queue.pacing.sendHourBerlin);
      add("Send date", inline(when(item.sendDate, dayLabel(item.sendDate, today)), h("span", "dk-mono", item.sendDate), ...(hour ? [hour] : [])));
    } else if (waitingOn(item)) {
      const next = nextSend(queue.pacing);
      add("Send date", next ? ["Goes out on the next open day, ", h("span", "dk-mono", next.date), next.text ? ` (${next.text})` : ""] : "Goes out on the next open day");
    }
    if (item.sendDate && item.dailyRemaining != null) {
      const limit = queue.pacing.days.find((d) => d.date === item.sendDate)?.limit || queue.pacing.dailyLimit;
      add("Daily slots", `${item.dailyRemaining} of ${limit || "the day's"} left that day`);
    }
    if (item.rollovers) add("Rollovers", item.rollovers === 1 ? "Once: the day was full, so it moved to the next open day." : `${item.rollovers} times: those days were full.`);

    if (item.approval?.reviewedBy) {
      const who = item.approval.basis === "governed" ? "Approved automatically" : `Approved by ${item.approval.reviewedBy}`;
      add("Approval", who, item.approval.revision ? `, revision ${item.approval.revision}` : "",
        item.approval.reviewedAt ? [" · ", when(item.approval.reviewedAt, clockText(item.approval.reviewedAt))] : "");
    }
    if (item.tags.length) add("Tags", h("span", "eq-tags", ...item.tags.map(chip)));
    const links = relatedLinks(item);
    if (links.length) add("Links", h("span", "eq-tags eq-links", ...links.map(linkOf)));

    return h("details", "eq-metadata", h("summary", "", "Delivery details"), dl);
  }

  const waitingOn = (item) => item.status === "pending-approval" || item.status === "changes-requested";

  function body(item, review) {
    if (review?.loading) return h("p", "eq-note", "Loading the exact version…");
    if (review?.error) return h("section", "eq-body", callout("danger", [review.error],
      [button("secondary", "Retry", () => void loadReview(item, generation))]));

    const frame = h("iframe", "eq-frame");
    frame.setAttribute("sandbox", "");
    frame.title = `Email message, revision ${item.revision ?? "unknown"}`;
    const html = item.html || item.text.split(/\r?\n\s*\r?\n/).map((text) =>
      `<p>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p>`).join("");
    // Styled mail may supply only its foreground, assuming a white canvas.
    // Unstyled mail uses the same palette as the Content queue preview.
    const styled = /<(?:style|link)\b|\s(?:style|color|bgcolor|background)\s*=/i.test(html);
    function setFrameTheme() {
      const root = documentRef.documentElement;
      const theme = documentRef.defaultView.getComputedStyle(root);
      const ink = styled ? "CanvasText" : theme.getPropertyValue("--dk-text-primary");
      const paper = styled ? "Canvas" : theme.getPropertyValue("--dk-bg-surface");
      const link = styled ? "LinkText" : theme.getPropertyValue("--dk-text-link");
      const pad = styled ? theme.getPropertyValue("--dk-space-2") : "0";
      const defaults = `<style>:root{color-scheme:${styled ? "only light" : theme.colorScheme}}
        :where(body){margin:0;padding:${pad};background:${paper};color:${ink};font:1rem/1.5 Arial,Helvetica,sans-serif;overflow-wrap:anywhere}
        :where(body)>:first-child{margin-block-start:0}
        :where(a){color:${link}}:where(img){max-width:100%;height:auto}</style>`;
      frame.srcdoc = html.replace(/^(\s*<!doctype[^>]*>)?/i, (doctype) => doctype + defaults);
    }
    setFrameTheme();
    if (!styled) {
      // The opaque sandbox cannot read the portal theme. Keep its palette in
      // sync while the frame is mounted and release it when the desk moves on.
      const observer = new MutationObserver((changes) => {
        if (!frame.isConnected) observer.disconnect();
        else if (changes.some((change) => change.type === "attributes")) setFrameTheme();
      });
      observer.observe(documentRef.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      observer.observe(documentList, { childList: true });
    }
    const routes = [
      ["To", item.recipients.map((r) => r.name ? `${r.name} <${r.email}>` : r.email).join(", ") || "No recipients"],
      ["Cc", item.cc.join(", ")], ["Bcc", item.bcc.join(", ")], ["Reply to", item.replyTo],
    ].filter(([, value]) => value);
    const replica = renderMail(documentRef, null, "", { textNode: frame, envelope: { from: item.from || "–", routes } });
    const attachments = (review?.content?.attachments || item.attachments || []).map((a) =>
      typeof a === "string" ? a : a?.name || a?.filename || "").filter(Boolean);
    return h("section", "eq-body", postStage(documentRef, "mail", replica),
      attachments.length ? h("p", "eq-note", `Attachments: ${attachments.join(", ")}`) : null);
  }

  // The bar under the message. One primary action, and only what this status allows.
  function foot(item, review) {
    const bar = h("div", "dk-split__foot eq-foot");
    if (actionError) bar.append(h("p", "eq-foot__error", actionError));
    const reject = () => { form = "reject"; paint(); };
    // Every decision names a revision. Without one the bar says so, and offers to read the queue again.
    if (!canDecide(item)) {
      bar.append(h("span", "eq-foot__note", NO_REVISION),
        button("secondary", "Reload the queue", () => void renderEmailQueueSurface({ refetch: true }), { action: "reload" }));
      return bar;
    }
    if (form === "changes") {
      const note = h("textarea", "dk-textarea");
      note.rows = 3;
      note.placeholder = "What should change before you approve it?";
      note.setAttribute("aria-label", "What should change");
      bar.append(h("div", "eq-foot__form", note),
        button("primary", "Send request", () => {
          if (!note.value.trim()) { note.setAttribute("aria-invalid", "true"); actionError = "Say what should change."; paint(); note.focus(); return; }
          void act(`${itemUrl(item.id)}/request-changes`, { revision: item.revision, note: note.value.trim() }, () => {
            notice = { tone: "success", text: "Changes requested. It comes back for approval once they are made." };
            moveOn(item.id);
          });
        }, { action: "request-changes" }),
        button("secondary", "Back", () => { form = ""; actionError = ""; paint(); }));
      bar.dataset.form = "changes";
      return bar;
    }
    if (form === "reject") {
      bar.append(h("span", "eq-foot__note", "Reject it? It will not be sent."),
        button("danger", "Reject email", () => void act(`${itemUrl(item.id)}/reject`, { revision: item.revision }, () => {
          notice = { tone: "success", text: "Email rejected." };
          moveOn(item.id);
        }), { action: "reject-confirm" }),
        button("secondary", "Keep", () => { form = ""; paint(); }));
      bar.dataset.form = "reject";
      return bar;
    }
    // What this status allows, and nothing else: no empty slot where another status would have a button.
    const status = item.status;
    const approve = button("primary", `Approve revision ${item.revision}`, () => void approveOne(item, review), { action: "approve" });
    // Fail closed: the exact copy has to be on screen before it can be approved.
    approve.disabled = busy || !review?.content;
    if (canApprove(item)) {
      const requestChanges = () => { form = "changes"; paint(); };
      const rejectButton = button("secondary", "Reject", reject, { action: "reject" });
      rejectButton.classList.add("promo-desk__minor", "promo-desk__reject");
      const more = createMoreMenu(documentRef, {
        open: form === "more",
        items: [{ label: "Reject", menu: "reject", danger: true, run: reject, disabled: busy }],
        onToggle(open, { silent = false } = {}) {
          form = open ? "more" : "";
          if (silent) return;
          paint();
          documentRef.querySelector(open ? ".eq-foot [data-menu]" : ".eq-foot [data-act=more]")?.focus();
        },
      });
      more.addEventListener("keydown", (event) => {
        if (event.key === "Escape") { form = ""; paint(); documentRef.querySelector(".eq-foot [data-act=more]")?.focus(); }
      });
      bar.append(h("div", "promo-desk__bar", approve,
        button("secondary", "Request changes", requestChanges, { action: "request-changes" }), rejectButton, more));
      return bar;
    }
    bar.append(...[
      status === "held" ? [button("primary", "Release", () => void act(`${itemUrl(item.id)}/release`, { revision: item.revision }, () => {
        notice = { tone: "success", text: "Released. It goes out on the next open day." };
      }), { action: "release" }),
      button("secondary", "Reject", reject, { action: "reject" })] : null,
      // A failed or blocked email only goes out again when someone puts it back.
      status === "scheduled" || status === "blocked" || status === "failed" ? [
        status === "scheduled" ? button("secondary", "Hold", () => void act(`${itemUrl(item.id)}/hold`, { revision: item.revision }, () => {
          notice = { tone: "warning", text: "On hold until you release it." };
        }), { action: "hold" })
          : button("primary", "Try again", () => void act(`${itemUrl(item.id)}/retry`, { revision: item.revision }, (result) => {
            notice = { tone: "success", text: `Back in the queue.${decided(result?.item)}` };
          }), { action: "retry" }),
        button("secondary", "Reject", reject, { action: "reject" })] : null,
      NOTED[status] ? h("span", "eq-foot__note", NOTED[status]) : null,
    ].filter(Boolean).flat());
    return bar;
  }

  const approveOne = (item, review) => act(`${itemUrl(item.id)}/approve`, { revision: item.revision, reviewToken: review.token }, (result) => {
    notice = { tone: "success", text: `Revision ${item.revision} approved.${decided(result?.item)}` };
    moveOn(item.id);
  });

  function detailPane() {
    const pane = h("section", "dk-split__detail eq-detail");
    const back = h("button", "dk-split__back");
    back.type = "button";
    back.innerHTML = SPLIT_BACK_ICON;
    back.setAttribute("aria-label", "Back to queue");
    back.addEventListener("click", () => go({ item: "" }));
    const blank = (title, desc, ...actions) => h("div", "dk-split__empty", h("div", "dk-empty",
      h("p", "dk-empty__title", title), desc ? h("p", "dk-empty__desc", desc) : null,
      actions.length ? h("div", "dk-empty__actions", ...actions) : null));
    if (!state.item) {
      // The empty pane says why it is empty, which is not always that the queue is.
      const rows = visible();
      const loaded = loadedAt && loadedFor === tabKey();
      let title = "Pick an email";
      let desc = "Its envelope comes first, then the message.";
      let actions = [];
      if (!loadedAt && loading) { title = "Loading…"; desc = ""; }
      else if (!loadedAt && loadError) { title = "Queue not loaded"; desc = "Use Retry in the list to load it again."; }
      else if (loaded && !queue.counts?.all) { title = "Queue clear"; desc = "Nothing is waiting. New emails show up here."; }
      else if (loaded && !rows.length) {
        title = "No emails here";
        desc = "No email matches these filters.";
        actions = [button("secondary", "Clear filters", () => go({ status: "all", tag: "", q: "", campaign: "" }))];
      } else if (state.status === "review" && queue.counts?.review) {
        title = `${queue.counts.review} to review`;
        desc = "Pick an email on the left. Its envelope comes first, then the message.";
      }
      pane.append(h("header", "dk-split__head", h("h2", "dk-split__title", "Email")), blank(title, desc, ...actions));
      return pane;
    }
    const item = current();
    const head = h("header", "dk-split__head", back, h("h2", "dk-split__title eq-title", item ? presented(item).subject || "(no subject)" : "Email"));
    if (!item) {
      const waiting = (loading || itemRead === state.item) && !missing;
      pane.append(head, blank(waiting ? "Loading…" : "This email is not in the queue", waiting ? "" : missing?.error || "It may have been removed.",
        waiting ? null : button("secondary", "Back to the queue", () => go({ item: "" }))));
      return pane;
    }
    const shown = presented(item);
    const review = canApprove(item) ? reviewFor(shown) : null;
    pane.append(head, h("div", "dk-split__scroll", outcome(shown), body(shown, review), deliveryDetails(shown)), foot(shown, review));
    return pane;
  }

  // ── Page ───────────────────────────────────────────────────────────────
  function toolbar() {
    // The server counts the whole queue, whatever tab is open.
    const counts = queue.counts;
    const tabs = h("div", "dk-tabs");
    tabs.setAttribute("role", "radiogroup");
    tabs.setAttribute("aria-label", "Show emails");
    for (const [value, label] of STATUS_FILTERS) {
      const tab = h("button", "dk-tab", label);
      tab.type = "button";
      tab.setAttribute("role", "radio");
      // A count is a fact about the queue, so it waits for one.
      if (counts) tab.append(h("span", "dk-count", String(counts[value] ?? 0)));
      tab.setAttribute("aria-checked", String(state.status === value));
      tab.dataset.status = value;
      tab.addEventListener("click", () => go({ status: value, item: "" }));
      tabs.append(tab);
    }
    const select = h("select", "dk-select");
    select.setAttribute("aria-label", "Tag");
    select.append(Object.assign(h("option", "", "All tags"), { value: "" }));
    for (const t of allTags(queue.items)) select.append(Object.assign(h("option", "", t), { value: t }));
    select.value = state.tag;
    select.addEventListener("change", () => go({ tag: select.value, item: "" }));
    const search = h("input", "dk-input eq-search");
    search.type = "search";
    search.placeholder = "Search subject or recipient";
    search.setAttribute("aria-label", "Search emails");
    search.value = state.q;
    // Enter and the change that follows it are one search.
    let sent = false;
    const submit = () => {
      const q = search.value.trim();
      if (sent || q === state.q) return;
      sent = true;
      go({ q, item: "" });
    };
    search.addEventListener("change", submit);
    search.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); submit(); } });
    return h("div", "dk-toolbar eq-toolbar", tabs, h("div", "dk-toolbar__end", select, search));
  }

  function pageHeader() {
    const { pacing, backlogTask, counts } = queue;
    const first = !loadedAt && loading;
    const failed = !loadedAt && !loading && loadError;
    const main = h("div", "dk-page-header__main",
      h("h1", "dk-page-header__title", "Email queue"),
      h("p", "dk-page-header__subtitle", first ? "Loading the queue…" : failed ? "The queue did not load." : subtitleText(counts, pacing)));
    // The task that has the assistant send what piles up past the daily pace.
    if (backlogTask && !first && !failed) {
      const date = String(backlogTask.date || "").slice(0, 10);
      main.append(h("p", "dk-page-header__subtitle eq-backlog", "Assistant task: ",
        link(taskPath(backlogTask.taskId), backlogTask.description || "Send the queued emails"),
        date ? ` · ${dayLabel(date, pacing.today)}` : ""));
    }
    return h("header", "dk-page-header", main);
  }

  function paint() {
    const split = h("div", "dk-split eq-split", listPane(), detailPane());
    split.setAttribute("data-view", state.item ? "detail" : "list");
    documentList.replaceChildren(h("section", "eq-queue dk-fill", pageHeader(), toolbar(), split));
  }

  async function renderEmailQueueSurface(options = {}) {
    const mine = ++generation;
    const params = (getActiveWorkspaceRoute?.() || {}).params || new URLSearchParams();
    const status = params.get("status") || "";
    const campaign = params.get("campaign") || "";
    const next = {
      item: params.get("item") || "",
      // A campaign's emails come from every status, unless the address says which.
      status: STATUS_FILTERS.some(([key]) => key === status) ? status : campaign ? "all" : "review",
      tag: params.get("tag") || "",
      q: params.get("q") || "",
      campaign,
    };

    if (next.item !== state.item) { form = ""; actionError = ""; missing = null; extra = null; }
    itemRead = "";
    // How the last action ended is news for a moment, not for the next visit: it goes with the copy it was made on.
    if (loadedAt && Date.now() - loadedAt > STALE_MS) notice = null;
    // Ticks belong to the list they were made in: a bar counting emails the desk cannot see is a trap.
    if (["status", "tag", "q", "campaign"].some((key) => next[key] !== state[key])) selection = new Map();
    state = next;
    setRouteTitle(state.item ? "Email" : "Email queue");
    // Fetch on the first visit, for a tab that was not loaded, after a failed one, when asked, or when the copy is old.
    const refetch = loadedFor !== tabKey() || !loadedAt || loadError || options.refetch || Date.now() - loadedAt > STALE_MS;
    // A link names one email, and the tab's list may not bring it: it is read
    // with the list, not after it, so the email shows as soon as it answers.
    const linked = state.item && !current() ? ensureItem(state.item, mine) : null;
    const listed = refetch ? load(mine).then(() => { if (mine === generation) paint(); }) : null;
    paint();
    await Promise.all([linked, listed]);
    if (mine !== generation) return;
    // The reloaded tab no longer brings an email it had.
    if (state.item && !current() && !linked) await ensureItem(state.item, mine);
    if (mine !== generation) return;
    const item = current();
    // Approving needs the exact copy; everything else shows what the row carries.
    if (item && canApprove(item) && !reviewFor(presented(item)).content) await loadReview(item, mine);
    syncBadge();
  }

  function syncBadge() {
    const node = documentRef.querySelector("#email-queue-nav-count");
    if (!node) return;
    // Before the queue has loaded there is no count worth showing; the server's count covers every tab.
    const count = loadedAt ? queue.counts?.review || 0 : 0;
    node.hidden = count === 0;
    node.textContent = count ? String(count) : "";
    if (count) node.setAttribute("aria-label", `${count} emails waiting for approval`);
    else node.removeAttribute("aria-label");
  }

  // The sidebar count before anyone opens the queue. The list comes filtered
  // to the emails waiting on a person, so it is one small request.
  async function refreshEmailQueueBadge() {
    try {
      const { counts } = normalizeQueue(await request(workApiUrl(QUEUE_API, { status: "review" })));
      const node = documentRef.querySelector("#email-queue-nav-count");
      if (!node) return;
      const waiting = counts?.review || 0;
      node.hidden = waiting === 0;
      node.textContent = waiting ? String(waiting) : "";
      if (waiting) node.setAttribute("aria-label", `${waiting} emails waiting for approval`);
      else node.removeAttribute("aria-label");
    } catch {
      // An unreadable queue leaves the count as it was; the page itself says what failed.
    }
  }

  return { renderEmailQueueSurface, refreshEmailQueueBadge };
}
