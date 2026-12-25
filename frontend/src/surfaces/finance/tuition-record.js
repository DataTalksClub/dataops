// One tuition agreement as a record page (dakit record detail). The page
// owns the canvas at /bookkeeping/tuition/<id>: the way back to the list, the
// student as context, one state badge with the amount and the due date, the
// step the status waits for with its one filled button, then what the
// agreement holds: details, notes, its Tasks and the signed document.
import { recordLayout, recordSkeletonMarkup } from "../../core/record.js";
import { askToConfirm } from "./record-confirm.js";

export const TUITION_LIST_PATH = "/bookkeeping?view=tuition";
export const tuitionAgreementPath = (id) => `/bookkeeping/tuition/${encodeURIComponent(id)}`;
/** The agreement a /bookkeeping/tuition/<id> address names, or "". */
export function tuitionAgreementIdOf(pathname) {
  const match = /^\/bookkeeping\/tuition\/([^/]+)\/?$/.exec(String(pathname || ""));
  try {
    return match ? decodeURIComponent(match[1]) : "";
  } catch {
    return "";
  }
}

export const TUITION_STATUSES = Object.freeze({
  conditional: { label: "Conditional" },
  due: { label: "Due", tone: "warning" },
  invoiced: { label: "Invoiced", tone: "info" },
  settled: { label: "Settled", tone: "success" },
  cancelled: { label: "Cancelled" },
});
const TASK_STATUS = { todo: "To do", waiting: "Waiting", done: "Done", skipped: "Skipped" };
const ORIGINAL_RECORD_KINDS = {
  DEAL: "Original agreement",
  ORGANIZATION: "Billing party",
  CONTACT: "Billing contact",
  HISTORY: "Agreement history",
  STATUS_REVIEW: "Billing classification review",
};

/** "2026-12-27" (or a timestamp) as "27 Dec 2026". */
export function tuitionDate(value) {
  const iso = String(value || "").slice(0, 10);
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(parsed);
}

/** "1200.00", "EUR" as "1,200.00 EUR". */
export function tuitionMoney(amount, currency) {
  if (!amount) return "";
  const number = Number(amount);
  const text = Number.isFinite(number)
    ? new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number)
    : String(amount);
  return `${text} ${currency || ""}`.trim();
}

/** Money is still expected and the agreed date has passed. */
export function tuitionIsOverdue(item, today) {
  return ["due", "invoiced"].includes(item.status) && Boolean(item.dueOn) && String(item.dueOn) < String(today || "");
}

/** The step the status waits for, and the status its one control moves to. */
export function tuitionNextStep(item) {
  if (item.status === "conditional") {
    return { text: "Wait for the payment trigger", meta: item.trigger, label: "Mark due", status: "due" };
  }
  if (item.status === "due") {
    return { text: "Send the invoice", meta: item.trigger, label: "Mark invoiced", status: "invoiced" };
  }
  if (item.status === "invoiced") {
    return {
      text: "Record the payment when it arrives",
      label: "Mark settled",
      status: "settled",
    };
  }
  return { idle: true, text: item.status === "settled" ? "Settled. Nothing is due." : "Cancelled. Nothing is due." };
}

function signedDocuments(item) {
  return (item.evidence || []).filter((entry) => entry.sourceKind === "ESIGN_SIGNED_PDF");
}
function originalRecords(item) {
  return (item.evidence || []).filter((entry) => entry.sourceKind !== "ESIGN_SIGNED_PDF");
}

function tasksSection(tasks, tasksError, e) {
  if (tasksError) {
    return recordLayout.sectionMarkup({
      title: "Tasks",
      attributes: "data-tuition-tasks",
      bodyHtml: '<p class="tuition-record__quiet" role="alert">The Tasks about this agreement could not be loaded.</p>',
    });
  }
  if (!tasks.length) return "";
  const open = tasks.filter((task) => !["done", "skipped"].includes(task.status)).length;
  const rows = [...tasks]
    .sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")))
    .map((task) => `<li class="tuition-record__row row-open">
      <a class="row-open__target" href="/tasks?taskId=${e(task.id)}">${e(task.description || "Billing task")}</a>
      <span class="tuition-record__row-meta">${e(TASK_STATUS[task.status] || "")}${
        task.date ? ` <span class="dk-mono">${e(tuitionDate(task.date))}</span>` : ""}</span>
    </li>`).join("");
  return recordLayout.sectionMarkup({
    title: "Tasks",
    meta: open ? `${open} open` : "All done",
    attributes: "data-tuition-tasks",
    bodyHtml: `<ul class="tuition-record__rows">${rows}</ul>`,
  });
}

function signedSection(item, e) {
  const documents = signedDocuments(item);
  if (!documents.length) return "";
  const rows = documents.map((entry) => {
    const signers = (entry.signers || []).map((signer) => signer.name).filter(Boolean);
    const signedBy = [...(entry.alreadySignedBy || []), ...signers].join(", ");
    const name = e(entry.title || "Signed agreement");
    return `<li class="tuition-record__row row-open">
      ${entry.pdfPath ? `<a class="row-open__target" href="${e(entry.pdfPath)}" target="_blank" rel="noopener">${name}</a>` : `<span>${name}</span>`}
      <span class="tuition-record__row-meta">${e([
        entry.signedAt ? `Signed ${tuitionDate(entry.signedAt)}` : "",
        signedBy ? `by ${signedBy}` : "",
      ].filter(Boolean).join(" "))}</span>
    </li>`;
  }).join("");
  return recordLayout.sectionMarkup({
    title: "Signed agreement",
    attributes: "data-tuition-signed",
    bodyHtml: `<ul class="tuition-record__rows">${rows}</ul>`,
  });
}

function originalRecordsDisclosure(item, e) {
  const records = originalRecords(item);
  if (!records.length) return "";
  const rows = records.map((source) => {
    const record = source.record || source;
    const facts = [
      record.title, record.amountDue && `${record.amountDue} ${record.currency || ""}`.trim(),
      record.invoiceNumber, tuitionDate(record.dueOn), record.note, record.notes, record.trigger,
    ].filter(Boolean);
    return [ORIGINAL_RECORD_KINDS[source.sourceKind] || "Original finance record", facts.join(" · ") || "Kept with this agreement"];
  });
  return `<div class="dk-disclosures">${recordLayout.disclosureMarkup({
    title: "Original records",
    meta: `${records.length} kept from the earlier billing records`,
    attributes: "data-tuition-originals",
    bodyHtml: recordLayout.factsMarkup(rows.map(([label, text]) => [label, { html: e(text) }])),
  })}</div>`;
}

/** The agreement as a record: head, the next step, then what it holds. */
export function tuitionRecordMarkup(item, { escapeHtml, today = "", tasks = [], tasksError = false } = {}) {
  const e = (value) => escapeHtml(String(value ?? ""));
  const state = TUITION_STATUSES[item.status] || { label: item.status };
  const step = tuitionNextStep(item);
  const corrections = Object.entries(TUITION_STATUSES)
    .filter(([status]) => status !== "cancelled" && status !== item.status && status !== step.status)
    .map(([status, { label }]) => ({ label: `Mark ${label.toLowerCase()}`, attributes: `data-tuition-status="${status}"` }));
  const facts = recordLayout.factsMarkup([
    // The Next band states the trigger while the agreement waits for it.
    ["Payment trigger", step.meta === item.trigger ? "" : item.trigger],
    ["Created", tuitionDate(item.createdAt)],
    ["Last changed", tuitionDate(item.updatedAt) === tuitionDate(item.createdAt) ? "" : tuitionDate(item.updatedAt)],
  ]);
  return recordLayout.markup({
    className: "tuition-record",
    attributes: `data-tuition-record="${e(item.id)}"`,
    headHtml: recordLayout.headMarkup({
      back: { label: "Tuition agreements", href: TUITION_LIST_PATH },
      context: `Tuition agreement · ${item.studentName || "Student not named"}`,
      title: item.title || "Untitled agreement",
      titleAttributes: 'tabindex="-1"',
      status: [
        { label: state.label, tone: state.tone, attributes: `data-tuition-state="${e(item.status)}"` },
        tuitionIsOverdue(item, today) ? { label: "Overdue", tone: "danger" } : null,
      ],
      facts: [
        item.amount ? { text: tuitionMoney(item.amount, item.currency), data: true } : "No amount agreed",
        item.dueOn ? `Due ${tuitionDate(item.dueOn)}` : "",
      ],
      secondary: [{ label: "Edit", attributes: "data-tuition-edit" }],
      more: [
        ...corrections,
        item.status === "cancelled" ? null : { label: "Cancel agreement…", danger: true, attributes: "data-tuition-cancel" },
      ],
    }),
    nextHtml: recordLayout.nextMarkup({
      text: step.text,
      meta: step.meta,
      idle: step.idle,
      action: step.status
        ? { label: step.label, variant: "primary", attributes: `data-tuition-status="${step.status}"` }
        : null,
    }),
    mainHtml: [
      recordLayout.sectionMarkup({ title: "Details", bodyHtml: facts }),
      item.notes
        ? recordLayout.sectionMarkup({ title: "Notes", bodyHtml: `<p class="tuition-record__notes">${e(item.notes)}</p>` })
        : "",
      tasksSection(tasks, tasksError, e),
      signedSection(item, e),
      originalRecordsDisclosure(item, e),
    ].join(""),
  });
}

/** No agreement at this address, or it could not be read. */
export function tuitionUnavailableMarkup({ missing, error = "" }, escapeHtml) {
  return recordLayout.markup({
    className: "tuition-record",
    headHtml: recordLayout.headMarkup({
      back: { label: "Tuition agreements", href: TUITION_LIST_PATH },
      title: missing ? "Tuition agreement not found" : "Tuition agreement unavailable",
    }),
    mainHtml: `<p role="${missing ? "status" : "alert"}">${escapeHtml(missing
      ? "No tuition agreement exists at this address. It may have been removed."
      : `The agreement could not be loaded: ${error}`)}</p>
      <div><button type="button" class="dk-button dk-button--secondary" data-tuition-retry>Retry</button></div>`,
  });
}

const field = (label, control, className = "") =>
  `<label class="tuition-form__field${className ? ` ${className}` : ""}"><span class="dk-label">${label}</span>${control}</label>`;

/** The add and edit form. A new agreement also picks the status it starts in. */
export function tuitionFormDialogMarkup() {
  const statuses = Object.entries(TUITION_STATUSES).filter(([status]) => status !== "cancelled")
    .map(([status, { label }]) => `<option value="${status}">${label}</option>`).join("");
  return `<dialog class="dk-dialog tuition-form-dialog" data-tuition-dialog aria-labelledby="tuition-form-title">
    <form method="dialog" data-tuition-form novalidate>
      <div class="dk-dialog__head"><h2 id="tuition-form-title" data-tuition-form-title></h2></div>
      <div class="dk-dialog__body">
        <div class="tuition-form">
          ${field("Student", '<input class="dk-input" name="studentName" required />')}
          ${field("Agreement or instalment", '<input class="dk-input" name="title" required />')}
          ${field("Payment trigger", '<input class="dk-input" name="trigger" required placeholder="The condition that was agreed" />', "tuition-form__wide")}
          ${field("Amount", '<input class="dk-input" name="amount" inputmode="decimal" />')}
          ${field("Currency", '<input class="dk-input" name="currency" maxlength="3" placeholder="EUR" autocapitalize="characters" autocomplete="off" spellcheck="false" />')}
          ${field("Due date, if one was agreed", '<input class="dk-input" name="dueOn" type="date" />')}
          ${field("Status", `<select class="dk-select" name="status">${statuses}</select>`, "tuition-form__status")}
          ${field("Notes", '<textarea class="dk-textarea" name="notes" rows="3"></textarea>', "tuition-form__wide")}
        </div>
        <p class="dk-field-error" role="alert" data-tuition-form-error></p>
      </div>
      <div class="dk-dialog__foot">
        <button type="button" class="dk-button dk-button--secondary" data-tuition-form-cancel>Cancel</button>
        <button type="submit" class="dk-button dk-button--primary" data-tuition-form-save>Save agreement</button>
      </div>
    </form>
  </dialog>`;
}

/**
 * Wires the form dialog inside `host`. `open(item)` edits an agreement (the
 * status is changed on the record, not here); `open()` adds one. A double
 * submit sends one request.
 */
export function createTuitionForm(host, { api, onSaved }) {
  host.insertAdjacentHTML("beforeend", tuitionFormDialogMarkup());
  const dialog = host.querySelector("[data-tuition-dialog]");
  const form = dialog.querySelector("[data-tuition-form]");
  const alert = form.querySelector("[data-tuition-form-error]");
  const save = form.querySelector("[data-tuition-form-save]");
  let editing = null;
  let saving = false;
  form.querySelector("[data-tuition-form-cancel]").addEventListener("click", () => dialog.close());
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    if (!form.reportValidity()) return;
    saving = true;
    save.disabled = true;
    form.setAttribute("aria-busy", "true");
    alert.textContent = "";
    const fields = Object.fromEntries(new FormData(form));
    for (const key of ["amount", "currency", "dueOn", "notes"]) fields[key] = String(fields[key] || "").trim() || null;
    if (fields.currency) fields.currency = fields.currency.toUpperCase();
    if (editing) delete fields.status;
    try {
      const saved = await api(editing ? `/${encodeURIComponent(editing.id)}` : "", {
        method: editing ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...fields, ...(editing ? { version: editing.version } : {}) }),
      });
      dialog.close();
      await onSaved(saved);
    } catch (error) {
      alert.textContent = error.message;
    } finally {
      saving = false;
      save.disabled = false;
      form.removeAttribute("aria-busy");
    }
  });
  return {
    open(item = null) {
      editing = item;
      form.reset();
      alert.textContent = "";
      dialog.querySelector("[data-tuition-form-title]").textContent = item ? "Edit tuition agreement" : "New tuition agreement";
      form.querySelector(".tuition-form__status").hidden = Boolean(item);
      for (const name of ["studentName", "title", "trigger", "amount", "currency", "dueOn", "notes"]) {
        form.elements[name].value = item?.[name] || "";
      }
      dialog.showModal();
      form.elements.studentName.focus();
    },
  };
}

/** Renders the agreement page into `root` and keeps it current after each change. */
export async function mountTuitionAgreementPage(root, context, id) {
  const { request, workApiUrl, escapeHtml, setRouteTitle, todayIsoDate } = context;
  const documentRef = root.ownerDocument || globalThis.document;
  const api = (path, options) => request(workApiUrl(`/api/tuition${path}`), options);
  const today = () => String(todayIsoDate?.() || new Date().toISOString()).slice(0, 10);
  root.innerHTML = `<p class="dk-callout dk-callout--danger" role="alert" data-tuition-error hidden></p>
    <div data-tuition-page></div>`;
  const page = root.querySelector("[data-tuition-page]");
  const failure = root.querySelector("[data-tuition-error]");
  let item = null;
  let tasks = [];
  let tasksError = false;
  let busy = false;
  const alive = () => root.isConnected !== false;
  const fail = (message = "") => {
    failure.textContent = message;
    failure.hidden = !message;
  };
  function paint({ focus = false } = {}) {
    page.innerHTML = tuitionRecordMarkup(item, { escapeHtml, today: today(), tasks, tasksError });
    setRouteTitle?.(item.title || "Tuition agreement");
    if (focus) page.querySelector(".dk-record__title")?.focus?.();
  }
  async function load() {
    fail();
    page.innerHTML = recordSkeletonMarkup("Loading tuition agreement");
    // One wave: the agreement and the Tasks about it.
    const [agreement, about] = await Promise.allSettled([
      api(`/${encodeURIComponent(id)}`),
      request(workApiUrl("/api/tasks", { subjectType: "tuition-agreement", subjectId: id })),
    ]);
    if (!alive()) return;
    if (agreement.status === "rejected") {
      const missing = agreement.reason?.status === 404;
      page.innerHTML = tuitionUnavailableMarkup({ missing, error: agreement.reason?.message || "request failed" }, escapeHtml);
      setRouteTitle?.(missing ? "Tuition agreement not found" : "Tuition agreement unavailable");
      return;
    }
    item = agreement.value;
    tasksError = about.status === "rejected";
    tasks = about.status === "fulfilled" ? about.value?.tasks || [] : [];
    paint({ focus: true });
  }
  async function change(fields) {
    if (busy || !item) return;
    busy = true;
    fail();
    try {
      const saved = await api(`/${encodeURIComponent(item.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...fields, version: item.version }),
      });
      if (!alive()) return;
      // The save answers with the agreement; its documents are unchanged.
      item = { ...saved, evidence: item.evidence };
      paint();
    } catch (error) {
      if (alive()) fail(`The agreement was not changed: ${error.message}`);
    } finally {
      busy = false;
    }
  }
  const form = createTuitionForm(root, {
    api,
    onSaved: (saved) => {
      item = { ...saved, evidence: item.evidence };
      paint();
    },
  });
  root.addEventListener("click", async (event) => {
    const target = event.target;
    if (target.closest("[data-tuition-retry]")) return void load();
    if (target.closest("[data-tuition-edit]")) return form.open(item);
    const status = target.closest("[data-tuition-status]")?.dataset.tuitionStatus;
    if (status) return void change({ status });
    if (target.closest("[data-tuition-cancel]")) {
      const confirmed = await askToConfirm({
        documentRef,
        title: "Cancel this agreement?",
        message: `${item.title} for ${item.studentName} will be marked cancelled and nothing more is expected from it. `
          + "The agreement and its documents stay on file.",
        confirmLabel: "Cancel agreement",
        cancelLabel: "Keep agreement",
      });
      if (confirmed) await change({ status: "cancelled" });
    }
  });
  await load();
}
