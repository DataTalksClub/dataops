// Sync Typefully (t126u): one button on the Promotion page, owners only.
// It runs POST /api/promotion/typefully/sync, which links every clear match
// between a Typefully draft (sets 188312 and 182343) and a DataOps unit, then
// opens a quick pick for the drafts it could not settle: suggested units as
// radio rows, any other unlinked unit of the same set from a select, and one
// Link button per draft (POST /typefully/link). Both calls set link fields
// only; nothing is published, moved or edited in Typefully. The dialog can be
// reopened and the sync run again at any time.
import { el, shortDate } from "./promotion-unit-card.js";

const SET_LABELS = { 188312: "Alexey's Typefully", 182343: "DTC Typefully" };

function optionMeta(option) {
  const when = option.plannedDate ? `${shortDate(option.plannedDate)}${option.plannedTime ? ` ${option.plannedTime}` : ""}` : "No date";
  const campaign = option.occasionTitle && option.occasionTitle !== option.occasionKey ? option.occasionTitle : "";
  return [option.channel, when, campaign].filter(Boolean).join(" · ");
}

function draftMeta(pick) {
  const when = pick.scheduledDate ? `Scheduled ${shortDate(pick.scheduledDate.slice(0, 10))}` : "Unscheduled";
  return [SET_LABELS[pick.socialSetId] || `Set ${pick.socialSetId}`, `Draft ${pick.draftId}`, when].join(" · ");
}

export function createTypefullySync({ documentRef, api, onLinked }) {
  let result = null;
  let linkedCount = 0;
  // draftId -> { unitId, title } once linked here; draftId -> message on failure.
  const done = new Map();
  const failed = new Map();
  const busy = new Set();
  let running = false;

  const button = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm promo-sync-button", "Sync Typefully");
  button.type = "button";
  button.hidden = true;
  button.dataset.promoSync = "";

  const dialog = el(documentRef, "dialog", "surface-dialog dk-dialog promo-sync-dialog");
  dialog.dataset.promoSyncDialog = "";
  dialog.setAttribute("aria-labelledby", "promo-sync-title");
  dialog.addEventListener("close", () => {
    if (linkedCount) void onLinked();
    linkedCount = 0;
  });

  const status = el(documentRef, "p", "dk-visually-hidden");
  status.setAttribute("role", "status");

  function setRunning(value) {
    running = value;
    button.disabled = value;
    button.textContent = value ? "Syncing…" : "Sync Typefully";
    if (value) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }

  async function run() {
    if (running) return;
    setRunning(true);
    status.textContent = "Syncing with Typefully…";
    try {
      result = await api("/typefully/sync", { method: "POST", body: JSON.stringify({}) });
      done.clear();
      failed.clear();
      linkedCount = result?.linked?.filter((item) => item.applied).length || 0;
    } catch (caught) {
      result = { error: caught?.message || "Typefully sync failed" };
    } finally {
      setRunning(false);
    }
    render();
    if (!dialog.open) dialog.showModal?.();
    dialog.open = true;
  }

  async function link(pick, unitId) {
    busy.add(pick.draftId);
    failed.delete(pick.draftId);
    render();
    try {
      const response = await api("/typefully/link", {
        method: "POST",
        body: JSON.stringify({ unitId, draftId: pick.draftId, socialSetId: pick.socialSetId }),
      });
      done.set(pick.draftId, { unitId, title: response?.unit?.title || unitId });
      linkedCount += 1;
      status.textContent = `Linked draft ${pick.draftId}`;
    } catch (caught) {
      failed.set(pick.draftId, caught?.message || "Could not link");
    } finally {
      busy.delete(pick.draftId);
    }
    render();
  }

  // Units already taken by this dialog drop out of every other pick.
  const takenUnits = () => new Set([...done.values()].map((item) => item.unitId));

  function renderPick(pick) {
    const card = el(documentRef, "fieldset", "promo-sync-pick");
    card.dataset.draftId = pick.draftId;
    const legend = el(documentRef, "legend", "promo-sync-pick__title", pick.draftTitle || pick.preview || "Untitled draft");
    card.append(legend, el(documentRef, "p", "promo-sync-pick__meta", draftMeta(pick)));
    if (pick.preview && pick.preview !== pick.draftTitle) card.append(el(documentRef, "p", "promo-sync-pick__preview", pick.preview));

    const linked = done.get(pick.draftId);
    if (linked) {
      card.dataset.state = "linked";
      const ok = el(documentRef, "p", "promo-sync-pick__done", `Linked to “${linked.title}”`);
      card.append(ok);
      return card;
    }

    const taken = takenUnits();
    const name = `promo-sync-${pick.socialSetId}-${pick.draftId}`;
    const candidates = (pick.candidates || []).filter((option) => !taken.has(option.unitId));
    const others = (result.options?.[pick.socialSetId] || []).filter(
      (option) => !taken.has(option.unitId) && !candidates.some((candidate) => candidate.unitId === option.unitId),
    );
    let chosen = "";
    const linkButton = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm promo-sync-pick__link", busy.has(pick.draftId) ? "Linking…" : "Link");
    linkButton.type = "button";
    linkButton.disabled = true;
    const choose = (value) => {
      chosen = value;
      linkButton.disabled = !chosen || busy.has(pick.draftId);
    };

    const radios = [];
    let select = null;
    if (candidates.length) {
      const list = el(documentRef, "div", "promo-sync-options");
      for (const option of candidates) {
        const row = el(documentRef, "label", "promo-sync-option");
        const input = el(documentRef, "input");
        input.type = "radio";
        input.name = name;
        input.value = option.unitId;
        input.addEventListener("change", () => {
          if (select) select.value = "";
          choose(option.unitId);
        });
        radios.push(input);
        const text = el(documentRef, "span", "promo-sync-option__text");
        text.append(
          el(documentRef, "span", "promo-sync-option__title", option.title),
          el(documentRef, "span", "promo-sync-option__meta", optionMeta(option)),
        );
        row.append(input, text);
        list.append(row);
      }
      card.append(list);
    }

    if (others.length) {
      const label = el(documentRef, "label", "dk-label promo-sync-other", candidates.length ? "Or another post" : "Link to a post");
      select = el(documentRef, "select", "dk-select");
      const blank = el(documentRef, "option", "", "Choose a post…");
      blank.value = "";
      select.append(blank);
      for (const option of others) {
        const item = el(documentRef, "option", "", `${option.title} · ${optionMeta(option)}`);
        item.value = option.unitId;
        select.append(item);
      }
      select.addEventListener("change", () => {
        for (const radio of radios) radio.checked = false;
        choose(select.value);
      });
      label.append(select);
      card.append(label);
    }

    if (!candidates.length && !others.length) {
      card.append(el(documentRef, "p", "dk-hint", "No unlinked post on this set. Create the post in DataOps first, then sync again."));
      return card;
    }
    if (failed.has(pick.draftId)) {
      const error = el(documentRef, "p", "dk-field-error", failed.get(pick.draftId));
      error.setAttribute("role", "alert");
      card.append(error);
    }
    linkButton.addEventListener("click", () => {
      if (chosen) void link(pick, chosen);
    });
    const actions = el(documentRef, "div", "promo-sync-pick__actions");
    actions.append(linkButton);
    card.append(actions);
    return card;
  }

  function summary() {
    const counts = result.counts || {};
    const open = (result.picks || []).filter((pick) => !done.has(pick.draftId)).length;
    const row = el(documentRef, "div", "dk-cluster promo-sync-summary");
    const badge = (tone, text, key) => {
      const item = el(documentRef, "span", `dk-badge${tone ? ` dk-badge--${tone}` : ""}`, text);
      item.dataset.syncCount = key;
      return item;
    };
    row.append(
      badge("success", `${(counts.linked || 0) + done.size} linked`, "linked"),
      badge("", `${counts.alreadyLinked || 0} already linked`, "already"),
      badge(open ? "warning" : "", `${open} to pick`, "pick"),
    );
    return row;
  }

  function render() {
    dialog.replaceChildren();
    const form = el(documentRef, "form", "promo-sync");
    form.method = "dialog";
    const head = el(documentRef, "div", "dk-dialog__head");
    const titles = el(documentRef, "div");
    const heading = el(documentRef, "h2", "", "Typefully sync");
    heading.id = "promo-sync-title";
    titles.append(heading, el(documentRef, "p", "", "Drafts in Alexey's and DTC Typefully with no DataOps post"));
    const close = el(documentRef, "button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => dialog.close());
    head.append(titles, close);

    const body = el(documentRef, "div", "dk-dialog__body dk-stack promo-sync__body");
    body.append(status);
    if (!result || result.error) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", result?.error || "Typefully sync failed");
      callout.setAttribute("role", "alert");
      body.append(callout);
    } else {
      body.append(
        summary(),
        el(documentRef, "p", "dk-hint promo-sync__safety", "Sync only links drafts to posts. It never publishes, moves or edits anything in Typefully."),
      );
      const linked = (result.linked || []).filter((item) => item.applied);
      if (linked.length) {
        const details = el(documentRef, "details", "promo-sync-linked");
        details.append(el(documentRef, "summary", "promo-sync-section__summary", `Linked just now · ${linked.length}`));
        const list = el(documentRef, "ul", "promo-sync-linked__list");
        for (const item of linked) {
          const li = el(documentRef, "li", "", `${item.draftTitle || `Draft ${item.draftId}`} → ${item.unitTitle}`);
          li.dataset.draftId = item.draftId;
          list.append(li);
        }
        details.append(list);
        body.append(details);
      }
      for (const item of [...(result.conflicts || []), ...(result.missing || []), ...(result.skipped || [])]) {
        const callout = el(
          documentRef,
          "div",
          "dk-callout dk-callout--warning",
          `Draft ${item.draftId}: ${String(item.reason || "").replace(/_/g, " ")}. Check it by hand.`,
        );
        callout.setAttribute("role", "status");
        body.append(callout);
      }
      const picks = result.picks || [];
      const suggested = picks.filter((pick) => pick.candidates?.length);
      const bare = picks.filter((pick) => !pick.candidates?.length);
      if (suggested.length) {
        const section = el(documentRef, "section", "dk-stack dk-stack--tight promo-sync-section");
        section.setAttribute("aria-label", "Pick a post");
        section.dataset.syncSection = "suggested";
        section.append(el(documentRef, "h3", "promo-sync-section__title", `Pick a post · ${suggested.length}`));
        for (const pick of suggested) section.append(renderPick(pick));
        body.append(section);
      }
      if (bare.length) {
        const section = el(documentRef, "details", "promo-sync-section promo-sync-section--bare");
        section.dataset.syncSection = "bare";
        section.open = !suggested.length;
        section.append(el(documentRef, "summary", "promo-sync-section__summary", `No likely post · ${bare.length}`));
        const list = el(documentRef, "div", "dk-stack dk-stack--tight");
        for (const pick of bare) list.append(renderPick(pick));
        section.append(list);
        body.append(section);
      }
      if (!picks.length) {
        const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
        empty.append(
          el(documentRef, "p", "dk-empty__title", "Everything is linked"),
          el(documentRef, "p", "dk-empty__desc", "Every draft in both Typefully sets has its DataOps post."),
        );
        body.append(empty);
      }
    }

    const foot = el(documentRef, "div", "dk-dialog__foot");
    const again = el(documentRef, "button", "dk-button dk-button--secondary", running ? "Syncing…" : "Sync again");
    again.type = "button";
    again.disabled = running;
    again.addEventListener("click", () => void run());
    const finish = el(documentRef, "button", "dk-button dk-button--primary", "Done");
    finish.type = "button";
    finish.addEventListener("click", () => dialog.close());
    foot.append(again, finish);
    form.append(head, body, foot);
    dialog.append(form);
  }

  button.addEventListener("click", () => void run());

  return {
    button,
    dialog,
    run,
    /** Show the button only to an owner; the API refuses everyone else. */
    setOwner(owner) {
      button.hidden = !owner;
    },
  };
}
