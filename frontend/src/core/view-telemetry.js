import { matchRoutePath } from "./route-patterns.js";
import { WORKSPACE_ROUTE_DEFINITIONS } from "./workspace.js";

// Usage telemetry: each workspace route render tells the backend which view
// and route pattern opened, so unused surfaces show up in the usage report
// (docs/usage-telemetry.md). Both values come from WORKSPACE_ROUTE_DEFINITIONS,
// so a renamed or new route reports itself with no list to keep in step. The
// pattern (`/sponsors/deals/:dealId`) is sent, never the concrete path.

export const VIEW_TELEMETRY_PATH = "/api/telemetry/view";
const MAX_REPORTS_PER_PAGE = 200;

export function viewTelemetryPayload(route) {
  if (!route || route.invalid || typeof route.path !== "string") return null;
  const matched = matchRoutePath(WORKSPACE_ROUTE_DEFINITIONS, route.path);
  if (!matched) return null;
  const pattern = matched.definition.canonicalPath || matched.pattern;
  const definition = WORKSPACE_ROUTE_DEFINITIONS[pattern] || matched.definition;
  return { view: definition.view, route: pattern };
}

// One report per route change: re-renders of the route already showing and
// dialog or filter changes on it are not new opens. Capped per page load.
export function createViewTelemetry({ send }) {
  let lastRoute = null;
  let sent = 0;
  return {
    report(route) {
      const payload = viewTelemetryPayload(route);
      if (!payload || payload.route === lastRoute || sent >= MAX_REPORTS_PER_PAGE) return false;
      lastRoute = payload.route;
      sent += 1;
      try {
        send(payload);
      } catch {
        // Telemetry never interrupts navigation.
      }
      return true;
    },
  };
}

// text/plain keeps the beacon a CORS-simple request when the API base is
// another origin; the backend parses the body as JSON either way.
export function beaconSender({ navigatorRef = globalThis.navigator, documentRef = globalThis.document, locationRef = globalThis.location } = {}) {
  return (payload) => {
    if (typeof navigatorRef?.sendBeacon !== "function") return;
    const apiBase = documentRef?.querySelector?.('meta[name="api-base"]')?.content?.trim() || locationRef?.origin;
    if (!apiBase) return;
    navigatorRef.sendBeacon(
      new URL(VIEW_TELEMETRY_PATH, apiBase).toString(),
      new Blob([JSON.stringify(payload)], { type: "text/plain;charset=UTF-8" }),
    );
  };
}

const pageViewTelemetry = createViewTelemetry({ send: (payload) => beaconSender()(payload) });

export function reportViewOpened(route) {
  return pageViewTelemetry.report(route);
}
