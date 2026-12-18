// The newsletter email editor: the body of the Email section on the issue
// page (/newsletter/<issueId>).
//
// Two panes, like a newsletter builder: on the left the email's subject and
// inbox preview, the ordered list of blocks (each opens into its own form) and
// "Add block" with a block-type picker; on the right a live preview of the
// whole email, re-rendered by DataOps from the unsaved form state as you type.
// Everything is stored in DataOps only; nothing is imported from or written to
// Relay here.
//
// The issue page owns what surrounds the editor: the next step with its one
// control (start the draft, open the full email for review), and the email's
// history and technical details. The editor tells the page about every draft
// it reads or saves through `onDraft`, and hands it `startDraft` and
// `loadHistory`.

import { collectFields, createDom, failureText, fieldControl, formatWhen, historyLine } from "./newsletter-editor-dom.js";

const enc = encodeURIComponent;
/** One-line summary of a block for its collapsed row. */
function blockSummary(block) {
  const data = block.data || {};
  const text = data.title || data.summary || data.issue_label || data.events || data.links || data.html || "";
  return String(text).split("\n")[0].slice(0, 90);
}

export function createNewsletterEditor({
  documentRef,
  request,
  workApiUrl,
  confirmFn,
  setTimeoutFn = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeoutFn = (id) => globalThis.clearTimeout(id),
  previewDelayMs = 400,
}) {
  const dom = createDom(documentRef);
  const { el, button } = dom;
  // `confirmFn(message, { title, confirmLabel })` answers true or false, now or later.
  const confirmUser = confirmFn || ((message) => globalThis.confirm(message));

  // The draft read on its own, so a page can start it beside its other reads
  // and hand the settled result to mount(). Never rejects.
  function readDraft(issueId) {
    let read;
    try {
      read = Promise.resolve(request(workApiUrl(`/api/newsletter-issues/${enc(issueId)}/draft`)));
    } catch (error) {
      read = Promise.reject(error);
    }
    return read.then((value) => ({ value }), (error) => ({ error }));
  }

  // `draftRead` is a readDraft() result already in flight: the page that
  // started it beside the issue itself shows one loading state for both.
  // `onDraft` hears `{ draft }`, `{ missing: true }` or `{ error }` after the
  // first read and after every save. `canStart` is false for an issue that no
  // longer takes a draft (sent or cancelled).
  async function mount(container, issueId, { draftRead = null, onDraft = null, canStart = true } = {}) {
    const base = workApiUrl(`/api/newsletter-issues/${enc(issueId)}/draft`);
    const section = el("div", "newsletter-editor");
    section.dataset.newsletterEditor = "";
    const status = el("p", "newsletter-editor__status");
    status.setAttribute("role", "status");
    status.dataset.editorStatus = "";
    const body = el("div", "newsletter-editor__body");
    section.append(status, body);
    container.append(section);

    let draft = null;
    let types = null;
    let openId = "";
    let pickerOpen = false;
    let previewTimer = null;
    let previewSeq = 0;
    let frame = null;
    let envelopeLines = null;
    let lastPreview = null;

    function say(message, tone = "info") {
      status.textContent = message;
      status.dataset.tone = tone;
    }

    function setDraft(next, message, tone = "success") {
      const hadApproval = draft?.approval?.state === "current";
      const wasScheduled = Boolean(draft?.locked);
      draft = next;
      render();
      onDraft?.({ draft });
      if (message) {
        const unscheduled = wasScheduled && !draft.locked ? " The Relay schedule was cancelled first (confirmed by Relay)." : "";
        const withdrawn = hadApproval && draft.approval?.state !== "current" ? " The owner's approval was withdrawn; review again before sending." : "";
        say(`${message}${unscheduled}${withdrawn}`, tone);
      }
      schedulePreview(0);
    }

    // ------------------------------------------------------------ live preview

    function editorState() {
      const envelope = section.querySelector("[data-envelope-form]");
      const subject = envelope?.querySelector('[name="subject"]')?.value ?? draft.subject;
      const previewText = envelope?.querySelector('[name="previewText"]')?.value ?? draft.previewText;
      const blocks = draft.blocks.map((block) => {
        const form = section.querySelector(`[data-block-form="${block.id}"]`);
        return { id: block.id, type: block.type, data: form && !block.readOnly ? collectFields(form) : block.data };
      });
      return { subject, previewText, blocks };
    }

    function schedulePreview(delay = previewDelayMs) {
      if (!draft || !frame) return;
      if (previewTimer) clearTimeoutFn(previewTimer);
      previewTimer = setTimeoutFn(refreshPreview, delay);
    }

    /** Put the latest rendered preview into the (possibly just rebuilt) pane. */
    function showPreview() {
      if (!lastPreview || !frame) return;
      frame.srcdoc = lastPreview.html;
      frame.dataset.previewState = "ready";
      envelopeLines.subject.textContent = lastPreview.subject || "(no subject yet)";
      envelopeLines.preview.textContent = lastPreview.previewText || "(no preview text yet)";
    }

    async function refreshPreview() {
      previewTimer = null;
      if (!draft || !frame) return;
      const seq = (previewSeq += 1);
      const state = editorState();
      try {
        const result = await request(`${base}/preview`, { method: "POST", body: JSON.stringify(state) });
        if (seq !== previewSeq) return;
        lastPreview = result.preview;
        showPreview();
      } catch (error) {
        if (seq !== previewSeq) return;
        frame.dataset.previewState = "failed";
        say(`Preview unavailable: ${error.message}`, "danger");
      }
    }

    // ------------------------------------------------------------ pieces

    // No draft: the section says so. The page's next step starts one.
    function renderEmpty() {
      const empty = el("p", "dk-hint", canStart ? "No email draft yet." : "No email was built in DataOps for this issue.");
      empty.dataset.editorEmpty = "";
      body.replaceChildren(empty);
    }

    let starting = false;
    /** Starts an empty draft. Resolves true when the draft exists. */
    async function startDraft() {
      if (draft || starting) return Boolean(draft);
      starting = true;
      say("Starting the draft…");
      try {
        const result = await request(base, { method: "POST", body: "{}" });
        const staged = (result.sponsorStaging || []).filter((item) => item.status === "ok").length;
        setDraft(result.draft, staged ? `Draft started; the sponsor document was added.` : "Draft started. Add blocks on the left.");
        return true;
      } catch (error) {
        say(`Could not start the draft: ${error.message}`, "danger");
        return false;
      } finally {
        starting = false;
      }
    }

    function renderEnvelope() {
      const form = el("form", "dk-card newsletter-editor__envelope");
      form.dataset.envelopeForm = "";
      const subject = fieldControl(dom, { name: "subject", label: "Subject", kind: "text", required: true, default: "" }, draft.subject);
      const preview = fieldControl(dom, { name: "previewText", label: "Inbox preview text", kind: "text", required: false, default: "" }, draft.previewText);
      const save = button("Save subject", "secondary", "save-envelope");
      save.type = "submit";
      form.append(subject, preview, save);
      for (const input of [subject, preview].map((wrap) => wrap.querySelector("[data-block-field]"))) {
        input.addEventListener("input", () => schedulePreview());
      }
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        save.disabled = true;
        try {
          const fields = collectFields(form);
          const result = await request(base, { method: "PUT", body: JSON.stringify({ version: draft.version, subject: fields.subject, previewText: fields.previewText }) });
          setDraft(result.draft, result.changed ? "Subject saved." : "Subject unchanged.");
        } catch (error) {
          save.disabled = false;
          say(failureText(error), "danger");
        }
      });
      return form;
    }

    async function loadHistory(target, blockId = "") {
      target.replaceChildren(el("p", "dk-hint", "Loading history…"));
      try {
        const result = await request(`${base}/revisions${blockId ? `?block=${enc(blockId)}` : ""}`);
        target.replaceChildren();
        const list = el("ol", "newsletter-editor__history");
        list.dataset.history = "";
        for (const rev of [...result.revisions].reverse()) list.append(el("li", "", historyLine(rev)));
        target.append(result.revisions.length ? list : el("p", "dk-hint", "No history yet."));
      } catch (error) {
        target.replaceChildren(el("p", "dk-field-error", `History unavailable: ${error.message}`));
      }
    }

    async function guarded(run, failurePrefix = "") {
      try {
        await run();
      } catch (error) {
        say(`${failurePrefix}${failureText(error)}`, "danger");
      }
    }

    function renderBlock(block, index) {
      const item = el("li", "dk-card newsletter-editor__block");
      item.dataset.blockId = block.id;
      if (block.problems?.length) item.dataset.incomplete = "";
      const row = el("div", "newsletter-editor__block-row");
      const toggle = el("button", "newsletter-editor__block-toggle");
      toggle.type = "button";
      toggle.dataset.blockToggle = block.id;
      toggle.setAttribute("aria-expanded", String(openId === block.id));
      toggle.append(el("strong", "", block.label), el("span", "newsletter-editor__snippet", blockSummary(block) || "Empty"));
      if (block.problems?.length) {
        const warn = el("span", "dk-badge dk-badge--warning", "Needs content");
        warn.dataset.blockProblems = "";
        toggle.append(warn);
      }
      if (block.sponsor && block.sponsorDocUrl) toggle.append(el("span", "dk-badge", "From sponsor doc"));
      toggle.addEventListener("click", () => {
        openId = openId === block.id ? "" : block.id;
        render();
      });
      const up = button("↑", "secondary", "up");
      const down = button("↓", "secondary", "down");
      up.setAttribute("aria-label", `Move ${block.label} up`);
      down.setAttribute("aria-label", `Move ${block.label} down`);
      up.disabled = !block.canMove || index === 0;
      down.disabled = !block.canMove || index === draft.blocks.length - 1;
      const move = (direction) => guarded(async () => {
        const result = await request(`${base}/blocks/${enc(block.id)}/move`, { method: "POST", body: JSON.stringify({ direction }) });
        setDraft(result.draft, `Moved ${block.label} ${direction}.`);
      });
      up.addEventListener("click", () => move("up"));
      down.addEventListener("click", () => move("down"));
      row.append(toggle, up, down);
      item.append(row);
      if (openId !== block.id) return item;

      const form = el("form", "newsletter-editor__block-form");
      form.dataset.blockForm = block.id;
      if (block.problems?.length) {
        const problems = el("ul", "newsletter-editor__problems");
        for (const problem of block.problems) problems.append(el("li", "", problem));
        form.append(problems);
      }
      let save = null;
      if (block.readOnly) {
        const values = el("dl", "newsletter-editor__values");
        values.dataset.blockReadonly = "";
        for (const field of block.fields || []) {
          if (block.data?.[field.name]) values.append(el("dt", "", field.label), el("dd", "", block.data[field.name]));
        }
        form.append(values);
        if (block.sponsorDocUrl) {
          form.append(el("p", "dk-hint", "This sponsor block comes from the slot's sponsor document; every doc save updates it here."));
          const link = el("a", "dk-link", "Edit in sponsor doc");
          link.href = block.sponsorDocUrl;
          link.target = "_blank";
          link.rel = "noreferrer";
          link.dataset.sponsorDocLink = "";
          form.append(link);
        }
      } else {
        for (const field of block.fields || []) {
          const control = fieldControl(dom, field, block.data?.[field.name]);
          control.querySelector("[data-block-field]").addEventListener("input", () => schedulePreview());
          form.append(control);
        }
        save = button("Save block", "primary", "save");
        save.type = "submit";
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          save.disabled = true;
          try {
            const result = await request(`${base}/blocks/${enc(block.id)}`, { method: "PUT", body: JSON.stringify({ version: block.version, data: collectFields(form) }) });
            setDraft(result.draft, result.changed ? `Saved ${block.label}.` : `${block.label}: no changes.`);
          } catch (error) {
            save.disabled = false;
            say(failureText(error), "danger");
          }
        });
      }
      // The block's own actions: Save leads, History and Delete follow it.
      const actions = el("div", "newsletter-editor__block-actions");
      if (save) actions.append(save);
      const history = el("div", "newsletter-editor__block-history");
      const historyButton = button("History", "secondary", "history");
      historyButton.addEventListener("click", () => loadHistory(history, block.id));
      actions.append(historyButton);
      if (block.canDelete) {
        const remove = button("Delete block", "secondary", "delete");
        remove.classList.add("newsletter-editor__delete");
        remove.addEventListener("click", () => guarded(async () => {
          const sure = await confirmUser(`Delete "${block.label}" from this draft? Its content goes with it.`, { title: "Delete block", confirmLabel: "Delete block" });
          if (!sure) return;
          const result = await request(`${base}/blocks/${enc(block.id)}`, { method: "DELETE" });
          if (openId === block.id) openId = "";
          setDraft(result.draft, `Deleted ${block.label}.`);
        }));
        actions.append(remove);
      }
      form.append(actions);
      if (block.updatedByName) form.append(el("p", "dk-hint", `Last change: ${block.updatedByName}, ${formatWhen(block.updatedAt)}`));
      form.append(history);
      item.append(form);
      return item;
    }

    async function renderPicker(target) {
      target.replaceChildren(el("p", "dk-hint", "Loading block types…"));
      try {
        types ||= (await request(`${base}/types`)).types;
      } catch (error) {
        target.replaceChildren(el("p", "dk-field-error", `Block types unavailable: ${error.message}`));
        return;
      }
      target.replaceChildren();
      const grid = el("div", "newsletter-editor__picker");
      grid.dataset.blockPicker = "";
      grid.setAttribute("role", "group");
      grid.setAttribute("aria-label", "Block type");
      for (const type of types) {
        // Sponsor blocks are never offered: they come only from the slot's sponsor document.
        if (!type.addable) continue;
        const choice = button(type.label, "secondary", "pick");
        choice.dataset.blockType = type.type;
        choice.addEventListener("click", () => guarded(async () => {
          const result = await request(`${base}/blocks`, { method: "POST", body: JSON.stringify({ type: type.type }) });
          pickerOpen = false;
          openId = result.block.id;
          setDraft(result.draft, `Added ${type.label}. Fill it in on the left; the preview follows as you type.`);
        }));
        grid.append(choice);
      }
      target.append(grid);
    }

    function render() {
      body.replaceChildren();
      const panes = el("div", "newsletter-editor__panes");
      const left = el("div", "newsletter-editor__left");
      left.dataset.editorLeft = "";
      if (draft.locked) {
        // The page's next step says when it sends; this says what an edit does.
        const deliveryState = draft.delivery?.state;
        const lockMessage = deliveryState === "sending"
          ? "Edits are locked while Relay is sending."
          : deliveryState === "sent"
            ? "This email has already been sent; it can no longer be edited."
            : "Saving any change first cancels the Relay schedule (checked with Relay); then the email needs a new approval, test and schedule.";
        const lock = el("p", "newsletter-editor__locked", lockMessage);
        lock.dataset.draftLocked = "";
        left.append(lock);
      }
      for (const [slot, sync] of Object.entries(draft.sponsorSync || {})) {
        if (sync && sync.ok === false) {
          const failed = el("p", "dk-field-error", `Sponsor doc (${slot}) was not added: ${sync.error || "unknown error"}`);
          failed.dataset.sponsorSyncFailed = slot;
          left.append(failed);
        }
      }
      // What stands between the draft and approval, apart from the blocks
      // marked "Needs content" below: the subject and the sponsor slots.
      const general = (draft.problems || []).filter((problem) => !problem.blockId);
      if (general.length) {
        const list = el("ul", "newsletter-editor__problems");
        list.dataset.draftProblems = "";
        for (const problem of general) list.append(el("li", "", problem.message));
        left.append(list);
      }
      left.append(renderEnvelope());
      const list = el("ol", "newsletter-editor__blocks");
      list.dataset.blockList = "";
      draft.blocks.forEach((block, index) => list.append(renderBlock(block, index)));
      left.append(list);
      {
        const add = button(pickerOpen ? "Close block types" : "Add block", "secondary", "add");
        add.dataset.addBlock = "";
        const pickerBox = el("div", "newsletter-editor__add");
        add.addEventListener("click", () => {
          pickerOpen = !pickerOpen;
          add.textContent = pickerOpen ? "Close block types" : "Add block";
          if (pickerOpen) renderPicker(pickerBox);
          else pickerBox.replaceChildren();
        });
        if (pickerOpen) renderPicker(pickerBox);
        left.append(add, pickerBox);
      }

      const right = el("div", "newsletter-editor__right");
      right.dataset.editorRight = "";
      const envelope = el("dl", "newsletter-editor__envelope-preview");
      const subjectLine = el("dd", "", draft.subject || "(no subject yet)");
      const previewLine = el("dd", "", draft.previewText || "(no preview text yet)");
      envelope.append(el("dt", "", "Subject"), subjectLine, el("dt", "", "Preview"), previewLine);
      envelopeLines = { subject: subjectLine, preview: previewLine };
      frame = el("iframe", "newsletter-editor__frame");
      frame.title = "Live email preview";
      frame.setAttribute("sandbox", "");
      frame.dataset.livePreview = "";
      frame.dataset.previewState = "loading";
      right.append(el("h3", "newsletter-editor__pane-title", "Live preview"), envelope, frame);
      panes.append(left, right);
      body.append(panes);
      // Opening or closing a block rebuilds the panes: keep showing the last preview.
      showPreview();
    }

    if (!draftRead) say("Loading the email draft…");
    try {
      const read = await (draftRead || readDraft(issueId));
      if (read.error) throw read.error;
      draft = read.value.draft;
      say("");
      render();
      onDraft?.({ draft });
      schedulePreview(0);
    } catch (error) {
      if (error.code === "draft_missing") {
        say("");
        renderEmpty();
        onDraft?.({ missing: true });
      } else {
        say(`Email draft unavailable: ${error.message}`, "danger");
        onDraft?.({ error });
      }
    }
    return { section, startDraft, loadHistory, draft: () => draft };
  }

  return { mount, readDraft };
}
