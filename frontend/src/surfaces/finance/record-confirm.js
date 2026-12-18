// Asks before a destructive step on a finance record. The confirming button
// is the destructive one (dakit record detail, rule 10).
export function askToConfirm({ documentRef = globalThis.document, title, message, confirmLabel, cancelLabel = "Cancel" }) {
  const dialog = documentRef.createElement("dialog");
  if (typeof dialog.showModal !== "function") return Promise.resolve(Boolean(globalThis.confirm?.(message)));
  dialog.className = "dk-dialog record-confirm";
  const head = documentRef.createElement("div");
  head.className = "dk-dialog__head";
  const heading = documentRef.createElement("h2");
  heading.textContent = title;
  head.append(heading);
  const body = documentRef.createElement("div");
  body.className = "dk-dialog__body";
  const text = documentRef.createElement("p");
  text.textContent = message;
  body.append(text);
  const foot = documentRef.createElement("div");
  foot.className = "dk-dialog__foot";
  const cancel = documentRef.createElement("button");
  cancel.type = "button";
  cancel.className = "dk-button dk-button--secondary";
  cancel.textContent = cancelLabel;
  const confirm = documentRef.createElement("button");
  confirm.type = "button";
  confirm.className = "dk-button dk-button--danger";
  confirm.textContent = confirmLabel;
  confirm.dataset.confirmOk = "";
  foot.append(cancel, confirm);
  dialog.append(head, body, foot);
  documentRef.body.append(dialog);
  return new Promise((resolve) => {
    let answer = false;
    cancel.addEventListener("click", () => dialog.close());
    confirm.addEventListener("click", () => { answer = true; dialog.close(); });
    dialog.addEventListener("close", () => { dialog.remove(); resolve(answer); });
    dialog.showModal();
    cancel.focus();
  });
}
