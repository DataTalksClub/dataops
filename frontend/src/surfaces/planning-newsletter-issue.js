// The per-issue page at /newsletter/<issueId>: one newsletter issue as a
// record page (dakit record detail). It owns the canvas: the way back to the
// planner, the issue's name and state, the one next step, the Card, links and
// note, the sponsor slots, the performance of a sent issue and the email
// itself (operations/newsletter-editor.js). What each part says is built in
// planning-newsletter-issue-layout.js; this module reads, wires and repaints.
import { copyButton, createDisclosureMemory, namedLink, recordLayout } from "../core/record.js";
import { createNewsletterEditor } from "./operations/newsletter-editor.js";
import { renderNewsletterDialogMarkup, setupNewsletterDialog } from "./planning-newsletter-dialog.js";
import {
  historySummary,
  issueLoadingMarkup,
  issueNextMarkup,
  issueRecordMarkup,
  issueUnavailableMarkup,
  technicalRows,
} from "./planning-newsletter-issue-layout.js";
import { attachSlotControls } from "./planning-newsletter-slots.js";

const enc = encodeURIComponent;

/** Asks before a removal; the confirming button is the destructive one. */
function confirmDialogMarkup() {
  return `
    <dialog class="dk-dialog" data-issue-confirm aria-labelledby="newsletter-issue-confirm-title">
      <div class="dk-dialog__head"><h2 id="newsletter-issue-confirm-title" data-confirm-title></h2></div>
      <div class="dk-dialog__body"><p data-confirm-message></p></div>
      <div class="dk-dialog__foot">
        <button type="button" class="dk-button dk-button--danger" data-confirm-ok></button>
        <button type="button" class="dk-button dk-button--secondary" data-confirm-cancel>Cancel</button>
      </div>
    </dialog>`;
}

/** The draft as the page's parts read it: `{ draft }`, `{ missing: true }` or `{ error }`. */
function draftStateOf(read) {
  if (!read?.error) return { draft: read?.value?.draft || null, missing: !read?.value?.draft };
  return read.error.code === "draft_missing" ? { missing: true } : { error: read.error };
}

export function createNewsletterIssuePage(context) {
  const {
    documentList,
    getActiveWorkspaceRoute,
    request,
    setRouteTitle,
    todayIsoDate,
    workApiUrl,
  } = context;

  // The page now on screen: its surface, issue, draft state and editor.
  let page = null;
  const disclosureMemory = createDisclosureMemory();

  function askConfirm(message, { title = "Confirm", confirmLabel = "Confirm" } = {}) {
    const dialog = page?.surface.querySelector("[data-issue-confirm]");
    if (!dialog?.showModal) return Promise.resolve(Boolean(globalThis.confirm?.(message)));
    dialog.querySelector("[data-confirm-title]").textContent = title;
    dialog.querySelector("[data-confirm-message]").textContent = message;
    const ok = dialog.querySelector("[data-confirm-ok]");
    ok.textContent = confirmLabel;
    return new Promise((resolve) => {
      let answer = false;
      ok.onclick = () => { answer = true; dialog.close(); };
      dialog.querySelector("[data-confirm-cancel]").onclick = () => dialog.close();
      dialog.onclose = () => resolve(answer);
      dialog.showModal();
    });
  }

  const editor = createNewsletterEditor({ request, workApiUrl, confirmFn: askConfirm });

  function routeIssueId() {
    return getActiveWorkspaceRoute?.()?.params?.get("issueId") || "";
  }

  function showError(message) {
    const line = page?.surface.querySelector("[data-issue-error]");
    if (!line) return;
    line.textContent = message || "";
    line.hidden = !message;
  }

  /** The email's history and technical record, closed until asked for. */
  function renderDisclosures(current) {
    const holder = current.surface.querySelector("[data-issue-disclosures]");
    if (!holder) return;
    const draft = current.state.draft;
    if (!draft || !current.editor) {
      holder.hidden = true;
      holder.replaceChildren();
      return;
    }
    const id = current.item.id;
    const historyBody = document.createElement("div");
    const historyOpen = disclosureMemory.isOpen(id, "history");
    const history = recordLayout.disclosure({
      title: "History",
      meta: historySummary(draft),
      open: historyOpen,
      body: historyBody,
      attrs: { "data-issue-history": "" },
      onToggle: (open) => {
        disclosureMemory.set(id, "history", open);
        if (open) current.editor.loadHistory(historyBody);
      },
    });
    if (historyOpen) current.editor.loadHistory(historyBody);

    const rows = technicalRows(draft).map(([label, value, machine]) => {
      if (!value || !machine) return [label, value];
      const mono = document.createElement("span");
      mono.className = "dk-mono";
      mono.textContent = value;
      return [label, mono];
    });
    if (draft.webViewUrl) {
      const view = document.createElement("span");
      view.className = "newsletter-issue-links";
      view.append(namedLink("Open the browser view", draft.webViewUrl), copyButton("Copy link", draft.webViewUrl));
      rows.push(["Browser view", view]);
    }
    const technical = recordLayout.disclosure({
      title: "Technical details",
      meta: `Draft version ${draft.version}`,
      open: disclosureMemory.isOpen(id, "technical"),
      body: recordLayout.facts(rows),
      attrs: { "data-issue-technical": "" },
      onToggle: (open) => disclosureMemory.set(id, "technical", open),
    });
    holder.replaceChildren(history, technical);
    holder.hidden = false;
  }

  function paint(surface, item, read) {
    const current = { surface, item, state: draftStateOf(read), editor: null };
    page = current;
    surface.innerHTML = `${issueRecordMarkup(item, current.state, { today: todayIsoDate() })}
      ${renderNewsletterDialogMarkup()}${confirmDialogMarkup()}`;
    const refresh = () => openIssue(surface, item.id, { loading: false });
    const api = (path, options = {}) =>
      request(workApiUrl(`/api/newsletter-issues${path}`), { headers: { "content-type": "application/json" }, ...options });

    const dialog = surface.querySelector("dialog");
    current.openIssueDialog = setupNewsletterDialog({
      surface, dialog, form: dialog.querySelector("form"), api, load: refresh, editorLink: false,
    }).openIssueDialog;

    attachSlotControls(surface.querySelector("[data-issue-slots]"), {
      findIssue: () => current.item,
      request,
      workApiUrl,
      onChanged: refresh,
      onError: showError,
      confirmFn: askConfirm,
    });

    current.createCard = async (button) => {
      button.disabled = true;
      try {
        await api(`/${enc(item.id)}/card`, { method: "POST", body: JSON.stringify({ version: item.version }) });
        await refresh();
      } catch (error) {
        button.disabled = false;
        showError(`Could not create the card: ${error.message}`);
      }
    };

    // The editor reports every draft it reads or saves: the next step and the
    // closed rows follow the email without a reload of the page.
    const onDraft = (state) => {
      if (page !== current) return;
      current.state = state;
      const next = surface.querySelector("[data-issue-next]");
      if (next) next.innerHTML = issueNextMarkup(item, state);
      renderDisclosures(current);
    };
    const closed = item.status === "sent" || item.status === "cancelled";
    editor.mount(surface.querySelector("[data-issue-email]"), item.id, { draftRead: Promise.resolve(read), onDraft, canStart: !closed })
      .then((controller) => {
        current.editor = controller;
        if (page === current) renderDisclosures(current);
      })
      .catch((error) => console.error("Newsletter editor failed to render:", error));
  }

  // Only the latest read may paint: a slower answer for a page the person
  // already left, or refreshed again, is dropped.
  let openRevision = 0;
  async function openIssue(surface, issueId, { loading }) {
    const revision = ++openRevision;
    if (loading) {
      page = null;
      surface.innerHTML = issueLoadingMarkup();
    }
    // The email draft only needs the issue's id, so it is read beside the
    // issue: one loading state, then the whole page at once.
    const draftRead = editor.readDraft(issueId);
    let item = null;
    let read = null;
    try {
      [item, read] = await Promise.all([request(workApiUrl(`/api/newsletter-issues/${enc(issueId)}`)), draftRead]);
    } catch (error) {
      if (revision !== openRevision) return;
      if (!loading) {
        showError(`Could not reload the issue: ${error?.message || "unknown error"}`);
        return;
      }
      surface.innerHTML = issueUnavailableMarkup({ notFound: error?.status === 404, message: error?.message });
      return;
    }
    if (revision !== openRevision) return;
    paint(surface, item, read);
  }

  function onClick(surface, issueId, event) {
    const target = event.target;
    if (typeof target?.closest !== "function") return;
    if (target.closest("[data-issue-retry]")) {
      openIssue(surface, issueId, { loading: true });
      return;
    }
    const current = page;
    if (!current || current.surface !== surface) return;
    if (target.closest("[data-issue-edit]")) {
      current.openIssueDialog(current.item);
      return;
    }
    const createCard = target.closest("[data-issue-create-card]");
    if (createCard) {
      current.createCard(createCard);
      return;
    }
    const start = target.closest("[data-start-draft]");
    if (start && current.editor) {
      start.disabled = true;
      current.editor.startDraft().then((started) => {
        if (!started) start.disabled = false;
      });
    }
  }

  /** Renders the issue page when the route addresses one; false for the planner. */
  async function renderNewsletterIssuePage() {
    const issueId = routeIssueId();
    if (!issueId) return false;
    setRouteTitle("Newsletter");
    const surface = document.createElement("section");
    surface.className = "newsletter-surface newsletter-issue-page";
    surface.setAttribute("aria-labelledby", "newsletter-issue-title");
    surface.addEventListener("click", (event) => onClick(surface, issueId, event));
    documentList.replaceChildren();
    documentList.append(surface);
    await openIssue(surface, issueId, { loading: true });
    return true;
  }

  return { renderNewsletterIssuePage, routeIssueId };
}
