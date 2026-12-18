import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import vm from "node:vm";

import { WORKSPACE_ROUTE_DEFINITIONS } from "../src/core/workspace.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const indexHtml = readFileSync(path.join(repoRoot, "frontend/index.html"), "utf8");

const navMarkup = indexHtml.slice(indexHtml.indexOf('<nav class="dk-sidebar__nav"'), indexHtml.indexOf("</nav>"));

function navItems() {
  return [...navMarkup.matchAll(/<a ([^>]*\bworkspace-nav-button\b[^>]*)>/g)].map(([, attributes]) => {
    const attribute = (name) => attributes.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
    const classes = new Set(attribute("class").split(/\s+/));
    const current = attribute("aria-current");
    const set = current ? { "aria-current": current } : {};
    return {
      href: attribute("href"),
      view: attribute("data-workspace-view"),
      tasksSection: attribute("data-tasks-section"),
      classList: { add: (name) => classes.add(name), contains: (name) => classes.has(name) },
      getAttribute: (name) => (name === "href" ? attribute("href") : (set[name] ?? null)),
      setAttribute: (name, value) => {
        set[name] = value;
      },
    };
  });
}

function routeBootScript() {
  const scripts = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].filter(([, source]) =>
    source.includes("// Route boot:"),
  );
  assert.equal(scripts.length, 1, "index.html carries exactly one route boot script");
  return scripts[0];
}

/** The nav items the shell shows selected before the app module runs. */
function selectedBeforeBoot(pathname) {
  const items = navItems();
  const [, source] = routeBootScript();
  vm.runInNewContext(source, {
    location: { pathname },
    document: {
      querySelectorAll: (selector) => {
        assert.equal(selector, "#sidebar .workspace-nav-button");
        return items;
      },
    },
  });
  for (const item of items) {
    assert.equal(
      item.classList.contains("is-active"),
      item.getAttribute("aria-current") === "page",
      "the selected style and aria-current always travel together",
    );
  }
  return items.filter((item) => item.classList.contains("is-active"));
}

describe("sidebar selection on the first paint of a cold load", () => {
  test("the markup selects nothing on its own", () => {
    assert.doesNotMatch(navMarkup, /is-active|aria-current/);
  });

  test("the route boot runs right after the nav it marks, before the content area", () => {
    const script = routeBootScript();
    assert.ok(script.index > indexHtml.indexOf("</nav>"));
    assert.ok(script.index < indexHtml.indexOf('<main class="dk-main'));
    assert.match(indexHtml.slice(indexHtml.indexOf("</nav>") + "</nav>".length, script.index), /^\s*$/);
  });

  test("every routed address selects the destination the booted app selects", () => {
    for (const [pattern, definition] of Object.entries(WORKSPACE_ROUTE_DEFINITIONS)) {
      // A misspelled address is redirected to its canonical one by the app.
      if (definition.canonicalPath && definition.canonicalPath.split("/")[1] !== pattern.split("/")[1]) continue;
      const pathname = pattern.replace(/:[A-Za-z]+/g, "rec-1");
      const selected = selectedBeforeBoot(pathname);
      assert.equal(selected.length, 1, `${pathname} selects one destination`);
      if (definition.view === "tasks") {
        assert.equal(selected[0].tasksSection, definition.tasksSection, pathname);
      } else {
        assert.equal(selected[0].view, definition.view, pathname);
      }
    }
  });

  test("a cold deep link never shows the Queue selected", () => {
    for (const pathname of ["/sponsors/deals/deal-1", "/bookkeeping", "/newsletter/issue-1", "/documents/signing"]) {
      assert.deepEqual(
        selectedBeforeBoot(pathname).map((item) => item.tasksSection),
        [undefined],
        pathname,
      );
    }
  });

  test("the landing address and a trailing slash select like the app does", () => {
    assert.deepEqual(selectedBeforeBoot("/").map((item) => item.tasksSection), ["queue"]);
    assert.deepEqual(selectedBeforeBoot("/bookkeeping/").map((item) => item.view), ["bookkeeping"]);
  });

  test("an address no destination owns selects nothing until the app routes it", () => {
    for (const pathname of ["/sops/example.md", "/tasksomething", "/search"]) {
      assert.deepEqual(selectedBeforeBoot(pathname), [], pathname);
    }
  });
});
