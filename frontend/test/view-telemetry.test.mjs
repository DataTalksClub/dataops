import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { WORKSPACE_ROUTE_DEFINITIONS, workspaceRouteFor } from "../src/core/workspace.js";
import { beaconSender, createViewTelemetry, VIEW_TELEMETRY_PATH, viewTelemetryPayload } from "../src/core/view-telemetry.js";

// Mirrors the backend's isViewName / isViewRoute (backend/src/apiRequestTelemetry.ts):
// a route the backend would refuse is a route whose usage is never counted.
const VIEW_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const ROUTE_SEGMENT = /^(?:[a-z0-9][a-z0-9-]{0,39}|:[A-Za-z][A-Za-z0-9]{0,39})$/;
function backendAccepts({ view, route }) {
  if (!VIEW_NAME.test(view) || route.length > 120) return false;
  if (route === "/") return true;
  const segments = route.slice(1).split("/");
  return segments.length <= 6 && segments.every((segment) => ROUTE_SEGMENT.test(segment));
}

describe("view-open telemetry", () => {
  test("every registry route reports its own view and pattern, which the backend accepts", () => {
    for (const [pattern, definition] of Object.entries(WORKSPACE_ROUTE_DEFINITIONS)) {
      const path = pattern.replace(/:[A-Za-z]+/g, "record-1");
      const payload = viewTelemetryPayload(workspaceRouteFor(path, {}));
      const target = definition.canonicalPath || pattern;
      assert.deepEqual(payload, { view: WORKSPACE_ROUTE_DEFINITIONS[target].view, route: target }, pattern);
      assert.ok(backendAccepts(payload), `backend would refuse ${JSON.stringify(payload)}`);
    }
  });

  test("never sends a concrete record id", () => {
    const payload = viewTelemetryPayload(workspaceRouteFor("/sponsors/deals/secret-deal-42", {}));
    assert.equal(JSON.stringify(payload).includes("secret-deal-42"), false);
    assert.equal(viewTelemetryPayload({ invalid: true }), null);
    assert.equal(viewTelemetryPayload(null), null);
  });

  test("a route render sends one beacon; repeats of the same route send none", () => {
    const sent = [];
    const telemetry = createViewTelemetry({ send: (payload) => sent.push(payload) });
    telemetry.report(workspaceRouteFor("/tasks", {}));
    telemetry.report(workspaceRouteFor("/tasks", { date: "2026-12-01" }));
    telemetry.report(workspaceRouteFor("/calendar", {}));
    telemetry.report(workspaceRouteFor("/tasks", {}));
    assert.deepEqual(sent, [
      { view: "tasks", route: "/tasks" },
      { view: "calendar", route: "/calendar" },
      { view: "tasks", route: "/tasks" },
    ]);
  });

  test("caps reports per page load and survives a throwing sender", () => {
    let calls = 0;
    const telemetry = createViewTelemetry({ send: () => { calls += 1; throw new Error("offline"); } });
    for (let i = 0; i < 300; i += 1) {
      telemetry.report(workspaceRouteFor(i % 2 ? "/tasks" : "/calendar", {}));
    }
    assert.equal(calls, 200);
  });

  test("the beacon posts the payload to the API base", async () => {
    const beacons = [];
    const send = beaconSender({
      navigatorRef: { sendBeacon: (url, body) => { beacons.push([url, body]); return true; } },
      documentRef: { querySelector: () => ({ content: "https://api.example.test" }) },
      locationRef: { origin: "https://app.example.test" },
    });
    send({ view: "tasks", route: "/tasks" });
    assert.equal(beacons.length, 1);
    assert.equal(beacons[0][0], `https://api.example.test${VIEW_TELEMETRY_PATH}`);
    assert.deepEqual(JSON.parse(await beacons[0][1].text()), { view: "tasks", route: "/tasks" });
    beaconSender({ navigatorRef: {} })({ view: "tasks", route: "/tasks" });
  });
});
