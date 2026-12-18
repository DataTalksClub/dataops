import {
  ADMIN_ONLY_MESSAGE,
  ADMIN_ONLY_VIEWS,
  accessRole,
  isAdminAccess,
  isAdminRole,
  setAccessRole,
} from "../core/access.js";
import { currentOperatorFromPayload, localPreviewActor } from "./account.js";

// The last role the server reported, remembered per browser. The boot script
// in index.html reads it before first paint, so an admin's sidebar does not
// jump on reload and everyone else never sees the closed destinations flash.
// A stale value can only show a link the server then refuses.
export const ACCESS_ROLE_STORAGE_KEY = "dataops-access-role";
// An account record without a role is an ordinary, non-admin account.
const DEFAULT_ROLE = "operator";

/** The signed-in account's role, read from the server. */
export async function loadAccountRole({ readLocalPreviewContext, request, usersFromWorkPayload, workApiUrl }) {
  // A local preview has no session: the dev server names the acting account.
  const localContext = await readLocalPreviewContext();
  if (localContext?.actorEmail) {
    const members = usersFromWorkPayload(await request(workApiUrl("/api/users")));
    return localPreviewActor(members, localContext)?.user?.role || DEFAULT_ROLE;
  }
  return currentOperatorFromPayload(await request(workApiUrl("/api/me")))?.role || DEFAULT_ROLE;
}

export function createAccessShell({
  documentList,
  documentRef,
  getActiveWorkspaceRoute,
  isOperationsWorkspaceVisible,
  navigateCanonicalWorkspace,
  onAdminAccess = () => {},
  onRefreshed = () => {},
  readLocalPreviewContext,
  request,
  setRouteTitle,
  storage,
  usersFromWorkPayload,
  workApiUrl,
}) {
  // pending: nothing known yet; known: a role is in hand (remembered or
  // confirmed); failed: the server could not be asked and nothing is remembered.
  let status = "pending";

  function readRemembered() {
    try {
      return storage.getItem(ACCESS_ROLE_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  }

  function apply(role) {
    setAccessRole(role);
    documentRef.documentElement.dataset.access = isAdminRole(role) ? "admin" : "restricted";
  }

  // A role change repaints a closed address that is on screen: the surface
  // replaces the closed state for an admin, and the reverse.
  function onChange() {
    const route = getActiveWorkspaceRoute();
    if (!route || !ADMIN_ONLY_VIEWS.has(route.view) || !isOperationsWorkspaceVisible()) return;
    navigateCanonicalWorkspace(route.path, route.params, { route, history: "none", reload: true });
  }

  const remembered = readRemembered();
  apply(remembered);
  if (remembered) status = "known";

  /** Record the role the server reported for the signed-in account. */
  function learn(role) {
    const next = role || DEFAULT_ROLE;
    const changed = status !== "known" || isAdminRole(next) !== isAdminAccess();
    apply(next);
    status = "known";
    try {
      storage.setItem(ACCESS_ROLE_STORAGE_KEY, next);
    } catch {
      // Without storage the role is asked again on the next load.
    }
    if (changed) onChange();
    // Work that only an admin may ask the server for starts here, never before
    // the role is known: the sidebar count of an admin-only area, for one.
    if (changed && isAdminRole(next)) onAdminAccess();
  }

  async function refresh() {
    try {
      learn(await loadAccountRole({ readLocalPreviewContext, request, usersFromWorkPayload, workApiUrl }));
      onRefreshed();
    } catch {
      if (status === "known") return;
      status = "failed";
      onChange();
    }
  }

  /** Sign-out: the next person on this browser starts with nothing remembered. */
  function forget() {
    try {
      storage.removeItem(ACCESS_ROLE_STORAGE_KEY);
    } catch {
      // Nothing was remembered.
    }
  }

  function element(tag, className, text) {
    const node = documentRef.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function mount(state, children) {
    const wrap = element("div", "operations-home ops-surface ops-surface-access");
    wrap.dataset.accessState = state;
    const panel = element("div", "dk-empty");
    panel.append(...children);
    wrap.append(panel);
    documentList.classList.add("is-operations-home");
    documentList.classList.remove("is-unified-search");
    documentList.replaceChildren(wrap);
  }

  function renderAdminOnly() {
    setRouteTitle("Admin accounts only");
    const back = element("a", "dk-button dk-button--primary", "Back to Queue");
    back.href = "/tasks";
    back.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
      event.preventDefault();
      navigateCanonicalWorkspace("/tasks");
    });
    const actions = element("div", "dk-empty__actions");
    actions.append(back);
    mount("admin-only", [
      element("h1", "dk-empty__title", ADMIN_ONLY_MESSAGE),
      element("p", "dk-empty__desc", "The rest of the workspace is open as usual."),
      actions,
    ]);
  }

  function renderPending() {
    setRouteTitle("DataOps");
    const note = element("p", "dk-empty__desc", "Checking your account…");
    note.setAttribute("role", "status");
    mount("pending", [note]);
  }

  function renderFailed() {
    setRouteTitle("DataOps");
    const retry = element("button", "dk-button dk-button--primary", "Try again");
    retry.type = "button";
    retry.addEventListener("click", () => {
      status = "pending";
      onChange();
      refresh();
    });
    const actions = element("div", "dk-empty__actions");
    actions.append(retry);
    const title = element("h1", "dk-empty__title", "Could not check your account");
    title.setAttribute("role", "alert");
    mount("failed", [
      title,
      element("p", "dk-empty__desc", "This area opens for admin accounts once the workspace answers."),
      actions,
    ]);
  }

  /** Whether this view's own surface must not load for the signed-in account. */
  function isClosed(view) {
    return ADMIN_ONLY_VIEWS.has(view) && !isAdminAccess();
  }

  /**
   * Paint the closed state in place of a view's surface. Returns false when
   * the view is open to this account and its surface should render.
   */
  function renderClosedView(view) {
    if (!isClosed(view)) return false;
    if (status === "known") renderAdminOnly();
    else if (status === "failed") renderFailed();
    else renderPending();
    return true;
  }

  return {
    forget,
    getStatus: () => status,
    isClosed,
    learn,
    refresh,
    renderClosedView,
    role: accessRole,
  };
}
