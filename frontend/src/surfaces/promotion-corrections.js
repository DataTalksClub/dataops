/**
 * Per-post copy-bank correction notes in the Content queue detail pane.
 *
 * Each note records:
 *   1. Rejected or earlier copy
 *   2. What Alexey didn't like (comment)
 *   3. Final approved version (optional; falls back to the unit's current copy)
 *
 * Agents drafting new posts read these notes (via DataOps API/CLI or synced
 * copy-bank files) so rejected patterns are not repeated.
 */

function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function formatStamp(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Berlin",
  });
}

function fieldBlock(documentRef, labelText, name, value, { placeholder = "", required = false, rows = 3 } = {}, onInput) {
  const wrap = el(documentRef, "label", "dk-label promo-corrections__field");
  wrap.append(el(documentRef, "span", "promo-corrections__fieldlabel", labelText));
  const input = el(documentRef, "textarea", "dk-textarea promo-corrections__textarea");
  input.name = name;
  input.rows = rows;
  input.value = value || "";
  if (placeholder) input.placeholder = placeholder;
  if (required) input.required = true;
  input.addEventListener("input", () => onInput(input.value));
  wrap.append(input);
  return { wrap, input };
}

function renderCorrectionForm(documentRef, { unit, ui, actions, previousBody }) {
  const formState = ui.correctionForm;
  const isEdit = Boolean(formState.correctionId);
  const form = el(documentRef, "form", "promo-corrections__form");
  form.dataset.correctionForm = isEdit ? formState.correctionId : "new";

  const rejected = fieldBlock(
    documentRef,
    "Rejected or earlier copy",
    "rejectedCopy",
    formState.rejectedCopy,
    {
      placeholder: previousBody ? "Prefilled from the previous version" : "Paste the draft or line that did not work",
      required: true,
      rows: 3,
    },
    (val) => { formState.rejectedCopy = val; },
  );

  const comment = fieldBlock(
    documentRef,
    "What you didn't like",
    "comment",
    formState.comment,
    {
      placeholder: "e.g. Too long, included clock times, sounded AI-written",
      required: true,
      rows: 2,
    },
    (val) => { formState.comment = val; },
  );

  const approved = fieldBlock(
    documentRef,
    "Final approved version",
    "approvedCopy",
    formState.approvedCopy,
    {
      placeholder: "Leave as-is or adjust the approved copy to remember",
      rows: 3,
    },
    (val) => { formState.approvedCopy = val; },
  );

  const errorNode = el(documentRef, "p", "promo-corrections__error");
  errorNode.hidden = true;

  const submit = () => {
    const rejectedCopy = String(formState.rejectedCopy || "").trim();
    const commentText = String(formState.comment || "").trim();
    const approvedCopy = String(formState.approvedCopy || "").trim();
    if (!rejectedCopy) {
      errorNode.textContent = "Add the rejected or earlier copy.";
      errorNode.hidden = false;
      rejected.input.focus();
      return;
    }
    if (!commentText) {
      errorNode.textContent = "Add a short comment on what you didn't like.";
      errorNode.hidden = false;
      comment.input.focus();
      return;
    }
    errorNode.hidden = true;
    actions.saveCorrection(unit, {
      correctionId: formState.correctionId || undefined,
      rejectedCopy,
      comment: commentText,
      approvedCopy: approvedCopy || undefined,
    });
  };

  const cancel = () => {
    ui.correctionForm = null;
    actions.repaint();
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });
  form.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation?.();
      cancel();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  });

  const bar = el(documentRef, "div", "promo-corrections__formactions");
  const saveBtn = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", isEdit ? "Save changes" : "Save note");
  saveBtn.type = "submit";
  saveBtn.dataset.act = "save-correction";
  const cancelBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Cancel");
  cancelBtn.type = "button";
  cancelBtn.dataset.act = "cancel-correction";
  cancelBtn.addEventListener("click", cancel);
  bar.append(saveBtn, cancelBtn);

  form.append(rejected.wrap, comment.wrap, approved.wrap, errorNode, bar);
  return form;
}

function renderCorrectionItem(documentRef, { unit, item, ui, actions }) {
  const card = el(documentRef, "article", "promo-corrections__item");
  card.dataset.correctionId = item.id;

  const meta = el(documentRef, "div", "promo-corrections__meta");
  const stampText = [formatStamp(item.updatedAt || item.createdAt), item.updatedBy || item.createdBy].filter(Boolean).join(" · ");
  meta.append(el(documentRef, "span", "promo-corrections__stamp", stampText));

  const itemActions = el(documentRef, "div", "promo-corrections__itemactions");
  const editBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Edit");
  editBtn.type = "button";
  editBtn.dataset.act = "edit-correction";
  editBtn.addEventListener("click", () => {
    ui.correctionForm = {
      unitId: unit.id,
      correctionId: item.id,
      rejectedCopy: item.rejectedCopy || "",
      comment: item.comment || "",
      approvedCopy: item.approvedCopy || unit.body || "",
    };
    actions.repaint();
  });
  const delBtn = el(documentRef, "button", "dk-button dk-button--sm promo-desk__reject", "Delete");
  delBtn.type = "button";
  delBtn.dataset.act = "delete-correction";
  delBtn.addEventListener("click", () => actions.deleteCorrection(unit, item.id));
  itemActions.append(editBtn, delBtn);
  meta.append(itemActions);
  card.append(meta);

  const commentBlock = el(documentRef, "div", "promo-corrections__block promo-corrections__block--comment");
  commentBlock.append(
    el(documentRef, "p", "promo-corrections__label", "What didn't work"),
    el(documentRef, "p", "promo-corrections__comment", item.comment),
  );
  card.append(commentBlock);

  const rejectedBlock = el(documentRef, "div", "promo-corrections__block");
  rejectedBlock.append(
    el(documentRef, "p", "promo-corrections__label", "Rejected / earlier copy"),
    el(documentRef, "div", "promo-corrections__quote promo-corrections__quote--rejected", item.rejectedCopy),
  );
  card.append(rejectedBlock);

  const approvedText = item.approvedCopy || unit.body || "";
  if (approvedText) {
    const approvedBlock = el(documentRef, "div", "promo-corrections__block");
    const label = el(documentRef, "p", "promo-corrections__label", "Final approved version");
    if (!item.approvedCopy) label.append(el(documentRef, "span", "promo-corrections__hint", " · current copy"));
    approvedBlock.append(
      label,
      el(documentRef, "div", "promo-corrections__quote promo-corrections__quote--approved", approvedText),
    );
    card.append(approvedBlock);
  }

  return card;
}

export function createCorrectionsSection(documentRef, { unit, previousBody = "", ui, actions }) {
  const items = unit.corrections || [];
  const formOpen = ui.correctionForm?.unitId === unit.id;
  const section = el(documentRef, "section", "promo-corrections");
  section.setAttribute("aria-label", "Copy bank corrections");
  section.dataset.correctionsCount = String(items.length);

  const head = el(documentRef, "div", "promo-corrections__head");
  const titleWrap = el(documentRef, "div", "promo-corrections__titlewrap");
  titleWrap.append(el(documentRef, "h2", "promo-corrections__title", "Corrections & rejected versions"));
  if (items.length) {
    titleWrap.append(el(documentRef, "span", "dk-badge", String(items.length)));
  }
  head.append(titleWrap);

  if (!formOpen) {
    const addBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Add note");
    addBtn.type = "button";
    addBtn.dataset.act = "add-correction";
    addBtn.addEventListener("click", () => {
      ui.correctionForm = {
        unitId: unit.id,
        correctionId: null,
        rejectedCopy: previousBody || "",
        comment: "",
        approvedCopy: unit.body || "",
      };
      actions.repaint();
    });
    head.append(addBtn);
  }
  section.append(head);

  if (!items.length && !formOpen) {
    section.append(
      el(
        documentRef,
        "p",
        "promo-corrections__empty",
        "Record rejected copy and what to avoid next time so agents read it before drafting.",
      ),
    );
  }

  if (formOpen && !ui.correctionForm.correctionId) {
    section.append(renderCorrectionForm(documentRef, { unit, ui, actions, previousBody }));
  }

  if (items.length) {
    const list = el(documentRef, "div", "promo-corrections__list");
    for (const item of items) {
      if (formOpen && ui.correctionForm.correctionId === item.id) {
        list.append(renderCorrectionForm(documentRef, { unit, ui, actions, previousBody }));
      } else {
        list.append(renderCorrectionItem(documentRef, { unit, item, ui, actions }));
      }
    }
    section.append(list);
  }

  return section;
}
