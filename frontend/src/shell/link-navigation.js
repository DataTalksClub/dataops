// In-app links navigate in the app.
//
// Surfaces render record links as real anchors (`<a href="/sponsors/deals/…">`)
// so a modified click opens the record in a new tab and the address can be
// copied. A plain click on one must not leave the page: the browser would
// reload the whole application (shell, modules, session, bootstrap) just to
// show another surface, which is slow and paints the default view before the
// one that was asked for. This is the single place that turns a plain click on
// any workspace-route anchor into a route change; a surface never has to wire
// its own links, and a link added later is covered without anyone remembering.
//
// A surface that opens a link in place itself (a list–detail selection, a
// dialog) keeps doing so: it calls preventDefault, and this handler leaves
// every already-handled click alone.

// The address a plain click on an anchor asks this application for, or null
// when the browser must handle the click itself: a click already handled, a
// modified or non-primary click, a link that opens elsewhere (target,
// download), another origin or a fragment.
function plainClickUrl(event, locationRef) {
  if (event.defaultPrevented) return null;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = event.target?.closest?.("a[href]");
  if (!anchor) return null;
  const target = anchor.getAttribute("target");
  if ((target && target !== "_self") || anchor.hasAttribute("download")) return null;
  let url;
  try {
    url = new URL(anchor.getAttribute("href"), locationRef.href);
  } catch {
    return null;
  }
  return url.origin === locationRef.origin && !url.hash ? url : null;
}

// The workspace route a click on this anchor should open, or null when the
// address is not a workspace route (a document, a file, an API download, a
// standalone page) or the browser must handle the click itself.
export function workspaceRouteForClick(event, { locationRef, parseWorkspaceLocation }) {
  const url = plainClickUrl(event, locationRef);
  if (!url) return null;
  const route = parseWorkspaceLocation(`${url.pathname}${url.search}`);
  return route && !route.invalid ? route : null;
}

// The knowledge document a click on this anchor should open
// (`/06-finance/…/template.md` names `content/06-finance/…/template.md`), or
// null for any other address.
export function documentPathForClick(event, { locationRef, localDocPathFromHref }) {
  const url = plainClickUrl(event, locationRef);
  if (!url || url.search || url.pathname.startsWith("/api/")) return null;
  return localDocPathFromHref(url.pathname) || null;
}

// A link to a Task (`/tasks?taskId=…`, `/?taskId=…`), to a Card
// (`/cards?cardId=…`) or to a Task inside its Card
// (`/cards?cardId=…&taskId=…`) names a dialog, not a page: the Work Queue or
// the Cards board in the address is only where the dialog would sit on a cold
// load. Opened from another page, the dialog belongs over that page, so the
// operator keeps their place and the queue or the board is never loaded just
// to carry a dialog. Returns the dialogs to open, or null for a link to a page.
const DIALOG_HOST_PATHS = Object.freeze({ task: ["/", "/tasks"], card: ["/cards", "/cards/archive"] });

export function dialogLinkTarget(route) {
  if (!route?.modalTaskId && !route?.modalCardId) return null;
  const named = [...route.params.keys()].filter((name) => name !== route.cardParam && name !== "taskId");
  if (named.length) return null;
  if (!route.modalCardId && DIALOG_HOST_PATHS.task.includes(route.path)) return { taskId: route.modalTaskId };
  if (route.modalCardId && DIALOG_HOST_PATHS.card.includes(route.path)) {
    return route.modalTaskId ? { cardId: route.modalCardId, taskId: route.modalTaskId } : { cardId: route.modalCardId };
  }
  return null;
}

export function bindInAppLinks({
  canLeaveCurrentDocument,
  documentRef,
  getActiveWorkspaceRoute,
  localDocPathFromHref,
  locationRef,
  navigateCanonicalWorkspace,
  openDocument,
  parseWorkspaceLocation,
}) {
  documentRef.addEventListener("click", (event) => {
    const route = workspaceRouteForClick(event, { locationRef, parseWorkspaceLocation });
    if (!route) {
      // A document opens in the editor of this application; it asks about
      // unsaved work itself.
      const documentPath = documentPathForClick(event, { locationRef, localDocPathFromHref });
      if (!documentPath) return;
      event.preventDefault();
      openDocument(documentPath);
      return;
    }
    event.preventDefault();
    const dialogs = dialogLinkTarget(route);
    const page = dialogs ? getActiveWorkspaceRoute() : null;
    if (page && !page.invalid) {
      // Dialogs only: the page stays, so there is nothing to leave.
      const params = new URLSearchParams(page.params);
      // The link names every dialog it opens: a Task left open by the page
      // does not ride along under another Card.
      params.delete(page.cardParam);
      params.delete("taskId");
      if (dialogs.cardId) params.set(page.cardParam, dialogs.cardId);
      if (dialogs.taskId) params.set("taskId", dialogs.taskId);
      navigateCanonicalWorkspace(page.path, params);
      return;
    }
    Promise.resolve(canLeaveCurrentDocument()).then((canLeave) => {
      if (canLeave) navigateCanonicalWorkspace(route.path, route.params, { route });
    });
  });
}
