import { renderIcon } from "../../core/icons.js";
import { documentHref } from "../../core/links.js";
import { namedLink, recordLayout } from "../../core/record.js";
import { browserRequirementParts } from "../../core/task-display.js";

// A step's own bindings, read from its definition and nothing else: the
// process document it runs (`instructionDocId`, optionally one numbered step
// inside it) and any template documents. A `template.*` instruction document
// is the step's template binding; it never borrows from the Template-wide
// process-docs list.
export function templateStepBindings(task, resolveDocReference = () => null) {
  const bind = (id) => {
    const doc = id ? resolveDocReference(id) : null;
    return { id, title: doc?.title || id, href: doc?.path ? documentHref(doc.path) : "" };
  };
  const docId = typeof task?.instructionDocId === "string" ? task.instructionDocId.trim() : "";
  const isTemplateDoc = /^(text-)?template\./.test(docId);
  return {
    processDoc: docId && !isTemplateDoc ? bind(docId) : null,
    templates: docId && isTemplateDoc ? [bind(docId)] : [],
    instructionStepId: task?.instructionStepId ? String(task.instructionStepId) : "",
    instructionsUrl: typeof task?.instructionsUrl === "string" ? task.instructionsUrl : "",
  };
}

// The Templates Steps list. Open rows persist across surface rerenders, keyed
// by template and step ref.
export function createTemplateSteps({ dayOffsetLabel, humanize, resolveDocReference = () => null }) {
  const openStepRefs = new Set();

  // One Steps row: the name (with a browser glyph when the step needs an
  // interactive browser) and its due offset on the right. The row opens in
  // place to show that step's own instructions and settings, so the Steps
  // list and the Templates list both stay where they are.
  function renderTemplateStep(template, task) {
    const key = `${template.id}:${task.refId || task.description || ""}`;
    const item = document.createElement("li");
    item.className = "runtime-template-step";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "runtime-template-step-toggle";
    const name = document.createElement("strong");
    name.className = "runtime-template-step-name";
    name.append(document.createTextNode(task.description || task.refId || "Untitled task"));
    const browser = browserRequirementParts(task.browserRequirement);
    if (task.browserRequirement === "required") {
      const icon = renderIcon(browser.icon, { size: 14 });
      icon.classList.add("runtime-template-step-browser");
      icon.setAttribute("role", "img");
      icon.setAttribute("aria-label", browser.label);
      icon.removeAttribute("aria-hidden");
      const title = document.createElement("title");
      title.textContent = browser.label;
      icon.append(title);
      name.append(document.createTextNode(" "), icon);
    }
    const meta = document.createElement("span");
    meta.className = "runtime-template-step-due";
    meta.textContent = dayOffsetLabel(task.offsetDays, task.anchor);
    toggle.append(name, meta);
    const open = openStepRefs.has(key);
    toggle.setAttribute("aria-expanded", String(open));
    item.append(toggle);
    let detail = open ? renderTemplateStepDetail(template, task) : null;
    if (detail) item.append(detail);
    toggle.addEventListener("click", () => {
      const next = !openStepRefs.has(key);
      if (next) openStepRefs.add(key);
      else openStepRefs.delete(key);
      toggle.setAttribute("aria-expanded", String(next));
      if (next) {
        detail = renderTemplateStepDetail(template, task);
        item.append(detail);
      } else if (detail) {
        detail.remove();
        detail = null;
      }
    });
    return item;
  }

  // A document the reader cannot open still gets a name, never its id.
  function bindingLink(binding, title, suffix = "") {
    const label = title === binding.id ? humanize(String(title).split(".").pop()) : title;
    if (!binding.href) return `${label}${suffix}`;
    const link = namedLink(`${label}${suffix}`, binding.href);
    link.title = binding.id;
    return link;
  }

  // The step's own settings as label and value pairs, in plain words: other
  // steps by their names, never by their refs.
  function renderTemplateStepDetail(template, task) {
    const bindings = templateStepBindings(task, resolveDocReference);
    const stepName = (ref) => (template.taskDefinitions || []).find((step) => step.refId === ref)?.description || humanize(ref);
    const words = (values) => (Array.isArray(values) ? values.map(humanize).filter(Boolean).join(", ") : "");
    const browser = browserRequirementParts(task.browserRequirement);
    const rows = [];
    if (bindings.processDoc) {
      rows.push(["Process doc", bindingLink(
        bindings.processDoc,
        bindings.processDoc.title,
        bindings.instructionStepId ? ` · step ${bindings.instructionStepId}` : "",
      )]);
    } else if (task.instructionExemptReason) {
      rows.push(["Process doc", task.instructionExemptReason]);
    }
    for (const binding of bindings.templates) rows.push(["Template", bindingLink(binding, binding.title)]);
    if (bindings.instructionsUrl) rows.push(["Instructions", namedLink("Open the instructions", bindings.instructionsUrl)]);
    rows.push(
      ["Browser", browser.classified ? browser.label : ""],
      ["Owner role", humanize(task.ownerRole)],
      ["Kind", humanize(task.taskKind)],
      ["Tools", words(task.tools)],
      ["Requires", words(task.requires)],
      ["After", Array.isArray(task.dependsOn) ? task.dependsOn.map(stepName).join(", ") : ""],
      ["Optional group", humanize(task.optionalGroup)],
      ["Card link", task.requiredLinkName],
      ["Done when", task.closure?.successCriteria],
    );
    if (!rows.some(([, value]) => value)) rows.push(["Settings", "Nothing set for this step"]);
    return recordLayout.facts(rows, { className: "runtime-template-step-detail" });
  }

  return { renderTemplateStep };
}
