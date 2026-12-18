/**
 * The Content queue on a phone (promotion.js, promotion-unit-card.js).
 *
 *   PHONE_QUERY / isPhone(view)
 *     The width where the desk shows one pane at a time (dakit's split
 *     breakpoint): the list full screen, a tapped post full screen.
 *   attachSwipe(view, node, { step, allowed })
 *     A quick horizontal swipe on `node` calls step(+1) (left, next post) or
 *     step(-1) (right, previous). It never competes with text selection for
 *     inline comments: a touch that starts or ends with text selected, a
 *     long press (how a selection starts), a mostly vertical drag and a touch
 *     at the screen edges (the OS back gesture) are not swipes.
 *   trackKeyboard(view, target)
 *     Keeps `--promo-keyboard` on `target` at the height the on-screen
 *     keyboard covers, so the bar of an open form (the Request changes
 *     composer, the editor's Save) sits right above the keyboard.
 */

export const PHONE_QUERY = "(max-width: 820px)";

export const isPhone = (view = globalThis) => Boolean(view?.matchMedia?.(PHONE_QUERY)?.matches);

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
