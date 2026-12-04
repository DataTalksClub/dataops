/**
 * The Content queue on a phone (promotion.js, promotion-unit-card.js).
 *
 *   PHONE_QUERY / isPhone(view)
 *     The width where the desk shows one pane at a time (dakit's split
 *     breakpoint): the list full screen, a tapped post full screen.
 *   createMoreMenu(documentRef, { open, items, onToggle })
 *     -> span.promo-more: the bar's "More" button and, while `open`, its menu
 *     above the bar. Phones only (CSS); the desktop bar shows these actions
 *     as buttons. items: [{ label, menu, run, disabled?, danger?, checked? }]
 *     where `menu` names the item (data-menu) and `checked` (a boolean) makes
 *     it a switch, like "Show collapsed".
 *   attachSwipe(view, node, { step, allowed })
 *     A quick horizontal swipe on `node` calls step(+1) (left, next post) or
 *     step(-1) (right, previous). It never competes with text selection for
 *     inline comments: a touch that starts or ends with text selected, a
 *     long press (how a selection starts), a mostly vertical drag and a touch
 *     at the screen edges (the OS back gesture) are not swipes.
 *   trackKeyboard(view, target)
 *     Keeps `--promo-keyboard` on `target` at the height the on-screen
 *     keyboard covers, so the pinned bar (and the Request changes composer
 *     in it) sits right above the keyboard.
 */

export const PHONE_QUERY = "(max-width: 820px)";

export const isPhone = (view = globalThis) => Boolean(view?.matchMedia?.(PHONE_QUERY)?.matches);

const MORE_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
  + '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';

export function createMoreMenu(documentRef, { open = false, items = [], onToggle }) {
  const wrap = documentRef.createElement("span");
  wrap.className = "promo-more";
  const button = documentRef.createElement("button");
  button.type = "button";
  button.className = "dk-icon-button promo-more__button";
  button.dataset.act = "more";
  button.innerHTML = MORE_ICON;
  button.setAttribute("aria-label", "More actions");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", String(open));
  button.title = "More actions";
  button.addEventListener("click", () => onToggle(!open));
  wrap.append(button);
  if (!open) return wrap;
  const menu = documentRef.createElement("div");
  menu.className = "dk-menu promo-more__menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "More actions");
  for (const item of items) {
    const row = documentRef.createElement("button");
    row.type = "button";
    row.className = `dk-menu__item${item.danger ? " dk-menu__item--danger" : ""}`;
    row.dataset.menu = item.menu;
    row.disabled = Boolean(item.disabled);
    const label = documentRef.createElement("span");
    label.textContent = item.label;
    row.append(label);
    if (typeof item.checked === "boolean") {
      row.setAttribute("role", "menuitemcheckbox");
      row.setAttribute("aria-checked", String(item.checked));
      const knob = documentRef.createElement("span");
      knob.className = "dk-switch";
      knob.setAttribute("aria-hidden", "true");
      row.append(knob);
    } else {
      row.setAttribute("role", "menuitem");
    }
    row.addEventListener("click", () => {
      if (row.disabled) return;
      onToggle(false, { silent: true });
      item.run();
    });
    menu.append(row);
  }
  wrap.append(menu);
  return wrap;
}

const SWIPE_MIN = 72;
const SWIPE_MS = 450;
const EDGE = 24;

export function attachSwipe(view, node, { step, allowed = () => true }) {
  let start = null;
  const selecting = () => {
    const selection = view?.getSelection?.();
    return Boolean(selection && !selection.isCollapsed);
  };
  node.addEventListener("touchstart", (event) => {
    start = null;
    if (event.touches?.length !== 1 || !allowed() || selecting()) return;
    const touch = event.touches[0];
    const width = view?.innerWidth || 0;
    if (touch.clientX < EDGE || (width && touch.clientX > width - EDGE)) return;
    start = { x: touch.clientX, y: touch.clientY, at: Date.now() };
  }, { passive: true });
  node.addEventListener("touchend", (event) => {
    const from = start;
    start = null;
    const touch = event.changedTouches?.[0];
    if (!from || !touch || selecting() || !allowed()) return;
    const dx = touch.clientX - from.x;
    const dy = touch.clientY - from.y;
    if (Date.now() - from.at > SWIPE_MS || Math.abs(dx) < SWIPE_MIN || Math.abs(dy) * 2 > Math.abs(dx)) return;
    step(dx < 0 ? 1 : -1);
  }, { passive: true });
  node.addEventListener("touchcancel", () => {
    start = null;
  }, { passive: true });
}

export function trackKeyboard(view, target) {
  const viewport = view?.visualViewport;
  if (!viewport || !target?.style?.setProperty) return;
  const update = () => {
    const covered = Math.max(0, (view.innerHeight || 0) - viewport.height - viewport.offsetTop);
    target.style.setProperty("--promo-keyboard", `${Math.round(covered)}px`);
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  update();
}
