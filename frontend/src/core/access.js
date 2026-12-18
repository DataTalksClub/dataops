import { matchRoutePath } from "./route-patterns.js";
import { WORKSPACE_ROUTE_DEFINITIONS } from "./workspace.js";

// Two categories of account: admin and everyone else. An admin sees the whole
// workspace; every other account works without the areas below. The server
// enforces the same split (HTTP 403 `admin_only_area`); this module only keeps
// the browser from offering what the server would refuse.
export const ADMIN_ROLE = "admin";
export const ADMIN_ONLY_ERROR_CODE = "admin_only_area";
export const ADMIN_ONLY_MESSAGE = "This area is available to admin accounts only";

// Workspace views closed to non-admin accounts. Every route of a view is
// closed with it: /sponsors/* for the CRM, /documents/signing for Documents.
// The Email queue holds sponsor outreach, so the whole Sales group is closed.
export const ADMIN_ONLY_VIEWS = Object.freeze(
  new Set([
    "finance", "bookkeeping", "inventory", "sponsors", "sales-campaigns", "email-queue", "documents", "admin", "users",
  ]),
);

const item = (key, label) => Object.freeze({ key, label, adminOnly: ADMIN_ONLY_VIEWS.has(key) });
const group = (label, items) => Object.freeze({ label, items: Object.freeze(items) });

// The sidebar, in order. `key` is the item's `data-workspace-view`, or its
// `data-tasks-section` inside Tasks. frontend/index.html mirrors this list and
// a unit test keeps the two identical.
export const NAV_GROUPS = Object.freeze([
  group("Tasks", [
    item("queue", "Queue"),
    item("workflows", "Cards"),
    item("templates", "Templates"),
    item("recurring", "Recurring"),
    item("inbox", "Inbox"),
  ]),
  group("Operations", [item("newsletter", "Newsletter"), item("calendar", "Calendar"), item("podcast", "Podcast")]),
  group("Sales", [
    item("sponsors", "CRM"),
    item("sales-campaigns", "Sales campaigns"),
    item("email-queue", "Email queue"),
  ]),
  group("Finance", [item("finance", "Finance"), item("bookkeeping", "Bookkeeping"), item("inventory", "Inventory")]),
  group("Marketing", [
    item("plans", "Plans"),
    item("campaigns", "Campaigns"),
    item("promotion", "Content queue"),
    item("metrics", "Metrics"),
  ]),
  group("Knowledge", [item("operating-model", "Operating Model"), item("docs", "Process Docs")]),
  group("Admin", [item("documents", "Documents"), item("admin", "Admin"), item("users", "Users")]),
]);

export function isAdminRole(role) {
  return role === ADMIN_ROLE;
}

export function canSeeView(view, role) {
  return isAdminRole(role) || !ADMIN_ONLY_VIEWS.has(view);
}

/** The groups a role sees: closed items drop out, and a group left empty goes with them. */
export function visibleNavGroups(role) {
  return NAV_GROUPS.map(({ label, items }) => ({
    label,
    items: items.filter((entry) => canSeeView(entry.key, role)),
  })).filter(({ items }) => items.length > 0);
}

/** The closed view an address belongs to, or "" when the address is open to everyone. */
export function adminOnlyViewForPath(href) {
  const address = String(href || "");
  // Only workspace addresses can be closed; an outside link never is.
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(address)) return "";
  let path;
  try {
    path = new URL(address, "http://workspace.local").pathname;
  } catch {
    return "";
  }
  const view = matchRoutePath(WORKSPACE_ROUTE_DEFINITIONS, path)?.definition.view || "";
  return ADMIN_ONLY_VIEWS.has(view) ? view : "";
}

export function canOpenPath(href, role) {
  return isAdminRole(role) || !adminOnlyViewForPath(href);
}

export function isAdminOnlyError(error) {
  return error?.code === ADMIN_ONLY_ERROR_CODE;
}

// The signed-in account's role as this page currently knows it: "" until the
// server answered (or a remembered role was restored). Unknown is never admin.
let knownRole = "";

export function setAccessRole(role) {
  knownRole = typeof role === "string" ? role : "";
}

export function accessRole() {
  return knownRole;
}

export function isAdminAccess() {
  return isAdminRole(knownRole);
}

/** Whether the signed-in account may be offered a link to this workspace address. */
export function canOfferPath(href) {
  return canOpenPath(href, knownRole);
}
