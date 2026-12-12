import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { readAppCss, uncommentCss } from "./support/app-css.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

function read(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

describe("dakit adoption contract", () => {
  test("the vendored tokens are a byte-copy of the dakit build output", (t) => {
    const upstream = path.join(repoRoot, "../dakit/dist/tokens.css");
    if (!existsSync(upstream)) return t.skip("no ../dakit checkout beside this repo");
    assert.equal(
      read("frontend/src/dakit/tokens.css"),
      readFileSync(upstream, "utf8"),
      "frontend/src/dakit/tokens.css drifted from ../dakit/dist/tokens.css;"
        + " re-copy it: cp ../dakit/dist/tokens.css frontend/src/dakit/tokens.css",
    );
  });

  test("the vendored bundle is the dakit build output with fonts re-pathed", (t) => {
    const upstream = path.join(repoRoot, "../dakit/dist/dakit.css");
    if (!existsSync(upstream)) return t.skip("no ../dakit checkout beside this repo");
    const rebased = readFileSync(upstream, "utf8")
      .replaceAll("../fonts/", "./fonts/");
    assert.equal(
      read("frontend/src/dakit/dakit.css"),
      rebased,
      "frontend/src/dakit/dakit.css drifted from ../dakit/dist/dakit.css;"
        + " regenerate it: scripts/sync_dakit.sh",
    );
  });

  for (const checker of ["check-borders.mjs", "check-colors.mjs", "check-scale.mjs", "check-slop.mjs"]) {
    test(`the vendored ${checker} is a byte-copy of dakit scripts/${checker}`, (t) => {
      const upstream = path.join(repoRoot, `../dakit/scripts/${checker}`);
      if (!existsSync(upstream)) return t.skip("no ../dakit checkout beside this repo");
      assert.equal(
        read(`frontend/src/dakit/${checker}`),
        readFileSync(upstream, "utf8"),
        `frontend/src/dakit/${checker} drifted from ../dakit/scripts/${checker};`
          + " re-copy it: scripts/sync_dakit.sh",
      );
    });
  }

  test("the visuals renderer is the only path exempt from the dakit checkers", () => {
    // The image templates render exactly like the published images, in brand
    // colours, so they skip the app design rules. Nothing else may.
    const scripts = [
      ...Object.values(JSON.parse(read("package.json")).scripts),
      ...Object.values(JSON.parse(read("frontend/package.json")).scripts),
    ].join(" && ").split(/\s*&&\s*/);
    const runs = scripts.filter((command) => /check-(?:borders|colors|scale|slop)\.mjs/.test(command));
    assert.equal(runs.length, 8, "expected each checker in package.json and frontend/package.json");
    for (const command of runs) {
      const ignored = [...command.matchAll(/--ignore\s+(\S+)/g)].map((match) => match[1]);
      const expected = command.includes("frontend/src/dakit/") ? "frontend/src/visuals" : "src/visuals";
      assert.deepEqual(ignored, [expected], `only the visuals renderer may be exempt: ${command}`);
    }
  });

  test("the entry surface loads the bundle once before app styles in that order", () => {
    const head = read("frontend/index.html");
    const links = [...head.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)]
      .map((match) => match[1]);
    assert.deepEqual(
      links,
      [
        "/src/dakit/dakit.css",
        "/src/styles/base.css",
        "/src/styles/chrome.css",
        "/src/styles/finance.css",
        "/src/styles/operations.css",
        "/src/styles/cards.css",
        "/src/styles/planner.css",
        "/src/styles/refinements.css",
        "/src/styles/admin.css",
        "/src/styles/tasks-boards.css",
        "/src/styles/tasks-panels.css",
        "/src/styles/knowledge.css",
        "/src/styles/editor.css",
        "/src/styles/overrides.css",
        "/src/styles/responsive.css",
        "/src/styles/shell.css",
        "/src/styles/period-nav.css",
        "/src/styles/podcast.css",
        "/src/styles/inbox.css",
        "/src/styles/documents.css",
        "/src/styles/bookkeeping.css",
        "/src/styles/marketing.css",
        "/src/styles/metrics.css",
        "/src/styles/campaigns.css",
        "/src/styles/promotion.css",
        "/src/styles/outreach.css",
        "/src/styles/promotion-preview.css",
        "/src/styles/promotion-video.css",
      ],
      "index.html must load the dakit tokens, then the dakit bundle, then the app stylesheets in slice order",
    );

    const manifest = JSON.parse(read("backend/src/docs/frontend-assets.json"));
    for (const asset of ["src/dakit/tokens.css", "src/dakit/dakit.css"]) {
      assert.ok(
        manifest.files.includes(asset),
        `backend/src/docs/frontend-assets.json must serve ${asset};`
          + " the deployed handler 404s anything the manifest does not list",
      );
    }
  });

  test("app CSS uses dakit semantic roles, not primitive ramps", () => {
    const styles = uncommentCss(readAppCss());
    assert.doesNotMatch(
      styles,
      /var\(--dk-(?:gray|blue|green|amber|red)-\d+\)/,
    );
    assert.match(
      styles,
      /--attention-due:\s*var\(--dk-warning-text\)/,
    );
    assert.match(
      styles,
      /--attention-waiting:\s*var\(--dk-text-faint\)/,
    );
  });

  test("the vendored dakit files match lock while notification UI stays removed", () => {
    const output = execFileSync(
      process.execPath,
      ["frontend/src/dakit/sync.mjs", "--check", "--dest", "frontend/src/dakit"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.match(output, /files match lock/);

    const html = read("frontend/index.html");
    for (const retired of ["work-bell-button", "work-bell-panel", "dk-notif-trigger", "dk-notif-panel"]) {
      assert.equal(
        html.includes(retired),
        false,
        `frontend/index.html must not restore retired notification markup (${retired})`,
      );
    }
  });
});
