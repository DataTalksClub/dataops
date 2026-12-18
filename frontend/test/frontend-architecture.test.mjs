import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { readAppCss } from "./support/app-css.mjs";
import { extractDeclarations } from "../src/dakit/check-borders.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const MAX_MODULE_LINES = 1_000;

function read(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function frontendJavaScriptFiles() {
  const manifest = JSON.parse(read("backend/src/docs/frontend-assets.json"));
  return manifest.files.filter((file) => file.endsWith(".js") && !file.startsWith("src/dakit/"));
}

function frontendHarnessFiles() {
  const collect = (directory) =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return collect(entryPath);
      return entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)
        ? [path.relative(repoRoot, entryPath).split(path.sep).join('/')]
        : [];
    });

  return ["test", "e2e"].flatMap((directory) =>
    collect(path.join(repoRoot, "frontend", directory)),
  );
}

describe("frontend architecture contract", () => {
  test("prevents new or growing modules above 1,000 lines", () => {
    const oversized = frontendJavaScriptFiles()
      .map((file) => ({
        file,
        lines: read(`frontend/${file}`).split("\n").length,
      }))
      .filter(({ lines }) => lines > 1_000);

    assert.deepEqual(oversized, [], "frontend modules may not exceed 1,000 lines");
  });

  test("escapes HTML only through core/html.js", () => {
    // Entity literals mark a hand-rolled escaper; the one escaper lives in core.
    const entity = /["'`]&(?:amp|lt|gt|quot|#0*39);["'`]/;
    const local = frontendJavaScriptFiles()
      .filter((file) => file !== "src/core/html.js")
      .filter((file) => entity.test(read(`frontend/${file}`)));

    assert.deepEqual(local, [], "use escapeHtml from src/core/html.js");
  });

  test("never falls back to String or identity for escapeHtml", () => {
    // A String or identity fallback silently disables escaping: a value with
    // a quote breaks out of the double-quoted attributes the markup fills.
    // Every surface receives the core escaper through context or imports it.
    const fallbackPatterns = [
      [/(?:const|let|var)\s+escapeHtml\s*=/, "local escapeHtml binding"],
      [/function\s+escapeHtml\s*\(/, "local escapeHtml function"],
      [/function\s+esc\s*\(/, "local esc() helper"],
      [/\bescapeHtmlAttr\b/, "escapeHtmlAttr copy"],
      [/\bescapeHtml\s*=\s*String\b/, "escapeHtml = String"],
      [/\bescapeHtml\s*=\s*\(.*?\)\s*=>\s*String\(/, "escapeHtml default to String()"],
      [/\bescapeHtml\s*:\s*String\b/, "escapeHtml: String"],
      [/typeof\s+escapeHtml/, "typeof escapeHtml fallback check"],
      [/\?\s*escapeHtml\s*:\s*String/, "? escapeHtml : String"],
      [/\|\|\s*String\b.*escapeHtml|escapeHtml.*\|\|\s*String/, "escapeHtml || String"],
      [/\bescapeHtml\s*\|\|/, "escapeHtml || fallback"],
      [/\bescapeHtml\s*\?\?/, "escapeHtml ?? fallback"],
      [/escapeHtml:\s*\(s\)\s*=>\s*s/, "escapeHtml: (s) => s"],
      [/escapeHtml\s*=\s*\(s\)\s*=>\s*s/, "escapeHtml = (s) => s"],
    ];
    const offenders = [];
    for (const file of frontendJavaScriptFiles()) {
      if (file === "src/core/html.js") continue;
      const source = read(`frontend/${file}`);
      for (const [pattern, label] of fallbackPatterns) {
        if (pattern.test(source)) offenders.push(`${file}: ${label}`);
      }
    }
    assert.deepEqual(offenders, [], "pass the core escapeHtml through context or import it");
  });

  test("uses the core HTML escaper in frontend test and e2e harnesses", () => {
    const localEscaper = /(?:const|let|var)\s+escapeHtml\s*=|function\s+escapeHtml\s*\(|escapeHtml\s*:\s*(?:\([^)]*\)|[\w$]+)\s*=>/;
    const offenders = frontendHarnessFiles()
      .filter((file) => file !== "frontend/test/frontend-architecture.test.mjs")
      .filter((file) => localEscaper.test(read(file)));

    assert.deepEqual(offenders, [], "import escapeHtml from src/core/html.js");
  });

  test("keeps production source readable", () => {
    const longLines = [];
    for (const file of frontendJavaScriptFiles()) {
      read(`frontend/${file}`)
        .split("\n")
        .forEach((line, index) => {
          if (line.length > 180) {
            longLines.push(`${file}:${index + 1} (${line.length} characters)`);
          }
        });
    }
    assert.deepEqual(longLines, []);
  });
});

function frontendAssetFiles() {
  const manifest = JSON.parse(read("backend/src/docs/frontend-assets.json"));
  return manifest.files;
}

/**
 * Count the arguments of every call to `functionName` in `source`.
 *
 * Nested calls and trailing commas are tolerated so the scan reports the real
 * call shape instead of raw comma counts.
 */
function callArgumentCounts(source, functionName) {
  const counts = [];
  const pattern = new RegExp(`\\b${functionName}\\(`, "g");
  let match;
  while ((match = pattern.exec(source)) !== null) {
    let depth = 0;
    let segment = "";
    const segments = [];
    for (let index = match.index + match[0].length - 1; index < source.length; index += 1) {
      const character = source[index];
      if ("([{".includes(character)) {
        depth += 1;
        if (depth === 1) continue;
      } else if (")]}".includes(character)) {
        depth -= 1;
        if (depth === 0) break;
      } else if (character === "," && depth === 1) {
        segments.push(segment);
        segment = "";
        continue;
      }
      segment += character;
    }
    segments.push(segment);
    counts.push(segments.filter((value) => value.trim() !== "").length);
  }
  return counts;
}

describe("shell ownership contract", () => {
  test("keeps removed shell toolbar and borrowed save controls out of production source", () => {
    const removed = [
      ["#back-button selector", /(?<![\w-])#back-button\b/],
      ["#breadcrumb selector", /(?<![\w-])#breadcrumb\b/],
      ["#toolbar-title selector", /(?<![\w-])#toolbar-title\b/],
      ["global #save-state selector", /(?<![\w-])#save-state\b/],
      ["global .save-state class", /(?<![\w-])\.save-state\b/],
      ["global #discard-button selector", /(?<![\w-])#discard-button\b/],
      ["global #save-button selector", /(?<![\w-])#save-button\b/],
      ["back-button element", /id="back-button"/],
      ["breadcrumb element", /id="breadcrumb"/],
      ["toolbar-title element", /id="toolbar-title"/],
      ["save-state element", /id="save-state"/],
      ["discard-button element", /id="discard-button"/],
      ["save-button element", /id="save-button"/],
      ["backButton binding", /(?<![A-Za-z])backButton\b/],
      ["breadcrumb binding", /(?<![A-Za-z])breadcrumb\b/],
      ["toolbarTitle binding", /(?<![A-Za-z])toolbarTitle\b/],
      ["saveState binding", /(?<![A-Za-z])saveState\b/],
      ["saveButton binding", /(?<![A-Za-z])saveButton\b/],
      ["discardButton binding", /(?<![A-Za-z])discardButton\b/],
      ["setPageTitle writer", /\bsetPageTitle\b/],
      ["runtime editor chrome relocation", /\bcreateEditorChrome\b/],
      ["page-title coupled title resize", /\bgetResizeDocumentTitle\b/],
      ["Workspace navigation caption", /<div class="section-label">\s*Workspace\s*<\/div>/],
      ["#sidebar-resize element or selector", /(?<![\w-])#sidebar-resize\b/],
      ["resizing state class", /(?<![\w-])is-resizing-sidebar\b/],
      ["custom sidebar width storage", /dtc-sidebar-width/],
      ["sidebarResize binding", /\bsidebarResize\b/],
      ["attachSidebarResize writer", /\battachSidebarResize\b/],
      ["custom sidebar width writer", /\bsetSidebarWidth\b/],
      ["custom sidebar width restorer", /\brestoreSidebarWidth\b/],
      ["sidebar-only knowledge control class", /\bdocs-sidebar-only\b/],
      ["mobile New button id", /\bmobile-new-button\b/],
      ["mobileNewButton binding", /\bmobileNewButton\b/],
      ["new-document-button selector", /\bnew-document-button\b/],
      ["newDocumentButton binding", /\bnewDocumentButton\b/],
      ["doc-pin-button selector", /\bdoc-pin-button\b/],
      ["docPinButton binding", /\bdocPinButton\b/],
      ["recently viewed UI", /\brecently-viewed\b|\brecentlyViewed\b/i],
      ["recent-list selector", /\brecent-list\b/],
      ["recentList binding", /\brecentList\b/],
      ["changes-toggle selector", /\bchanges-toggle\b/],
      ["changesToggle binding", /\bchangesToggle\b/],
      ["filter-toggle selector", /\bfilter-toggle\b/],
      ["filterToggle binding", /\bfilterToggle\b/],
      ["filters expanded storage", /dtc-filters-expanded/],
      ["current pin storage", /dtc-pinned/],
      ["recently viewed storage", /dtc-recently-viewed/],
      ["toggleCurrentDocPin API", /\btoggleCurrentDocPin\b/],
      ["restoreFiltersExpanded API", /\brestoreFiltersExpanded\b/],
      ["setFiltersExpanded API", /\bsetFiltersExpanded\b/],
    ];

    const ghosts = [];
    for (const file of frontendAssetFiles()) {
      const source = read(`frontend/${file}`);
      for (const [name, pattern] of removed) {
        if (pattern.test(source)) ghosts.push(`${file}: ${name}`);
      }
    }
    assert.deepEqual(ghosts, []);
  });

  test("gives Process Docs ownership of its creation action", () => {
    const producers = frontendJavaScriptFiles().filter((file) =>
      read(`frontend/${file}`).includes('classList.add("ops-docs-create")'),
    );
    assert.deepEqual(producers, ["src/surfaces/knowledge/process-docs.js"]);
    assert.match(
      read("frontend/src/surfaces/knowledge/process-docs.js"),
      /label: "New process doc",\s+onClick: \(\) => showCreate\(\),/,
    );
    const admin = read("frontend/src/surfaces/operations/admin.js");
    assert.doesNotMatch(admin, /\bshowCreate\b|New process doc/);

    assert.match(admin, /renderSurfaceHeader\("Admin"/);
  });

  test("writes route titles through a single-argument contract", () => {
    const composition = read("frontend/src/runtime/surface-composition.js");
    assert.match(composition, /function setRouteTitle\(title\) \{/);
    assert.doesNotMatch(composition, /function setRouteTitle\([^)]*,/);
    // The removed second argument had a single producer: the breadcrumb path.
    assert.deepEqual(
      frontendAssetFiles().filter((file) =>
        /\boperationsViewPath\b/.test(read(`frontend/${file}`)),
      ),
      [],
    );

    const overloaded = [];
    for (const file of frontendAssetFiles().filter((name) => name.endsWith(".js"))) {
      const source = read(`frontend/${file}`);
      callArgumentCounts(source, "setRouteTitle").forEach((count, index) => {
        if (count > 1) overloaded.push(`${file}: call ${index + 1} passes ${count} arguments`);
      });
    }
    assert.deepEqual(overloaded, []);
  });

  test("gives the editor surface ownership of its save controls", () => {
    const markup = read("frontend/index.html");
    const editorView = markup.slice(
      markup.indexOf('<section id="editor-view"'),
      markup.indexOf('<section id="create-view"'),
    );
    for (const id of [
      "editor-inline-status",
      "editor-save-state",
      "editor-discard-button",
      "editor-save-button",
    ]) {
      assert.ok(editorView.includes(`id="${id}"`), `${id} belongs to the editor view`);
    }
    assert.match(
      editorView,
      /id="editor-save-state"[^>]*tabindex="-1"/,
      "save state receives completed mutation focus",
    );

    assert.doesNotMatch(markup, /page-toolbar|toolbar-actions/, "the shell has no top toolbar");
    assert.match(markup, /<div class="dk-sidebar__foot">/, "global actions live in the sidebar footer");
    const sidebar = markup.slice(
      markup.indexOf('<aside id="sidebar"'),
      markup.indexOf("</aside>"),
    );
    for (const id of ["sidebar-collapse-button", "settings-button"]) {
      assert.ok(sidebar.includes(`id="${id}"`), `${id} belongs to the sidebar`);
    }
    for (const id of ["view-toggle-button", "doc-menu-button"]) {
      assert.ok(editorView.includes(`id="${id}"`), `${id} belongs to the editor view`);
    }

    const bindings = read("frontend/src/shell/dom-bindings.js");
    assert.match(bindings, /editorInlineStatus: "#editor-inline-status"/);
    assert.match(bindings, /editorSaveState: "#editor-save-state"/);
    assert.match(bindings, /editorDiscardButton: "#editor-discard-button"/);
    assert.match(bindings, /editorSaveButton: "#editor-save-button"/);
    assert.equal(
      bindings.match(/dom\.editorSaveButton\.addEventListener\("click", handlers\.saveCurrentDocument\)/g)
        ?.length,
      1,
    );
    assert.equal(
      bindings.match(/dom\.editorDiscardButton\.addEventListener\("click", handlers\.discardDraft\)/g)
        ?.length,
      1,
    );

    const editorIndex = read("frontend/src/surfaces/document-editor/index.js");
    assert.doesNotMatch(editorIndex, /createElement\("footer"\)/);
    assert.match(
      editorIndex,
      /writeEditorFeedback\(context\.editorInlineStatus, message, options\)/,
    );

    const lifecycle = read("frontend/src/surfaces/document-editor/lifecycle.js");
    assert.match(lifecycle, /editorSaveButton\.disabled = !hasChanges;/);
    assert.match(lifecycle, /editorDiscardButton\.disabled = !documentState\.hasDraft;/);
    assert.match(lifecycle, /editorSaveState\.textContent = message;/);
    assert.match(lifecycle, /restoreMutationFocus\(\);/);
    assert.doesNotMatch(lifecycle, /has-changes|classList\.(?:add|remove|toggle)\("flash"\)/);

    const events = read("frontend/src/runtime/application-events.js");
    assert.match(events, /!editorSaveButton\.disabled/);
  });

  test("shows editor mutation controls only on the editor route", () => {
    const styles = readAppCss();
    assert.match(
      styles,
      /body\[data-view="library"\] \.editor-view,[\s\S]*?body\[data-view="create"\] \.editor-view \{\n  display: none;\n\}/,
    );
    assert.doesNotMatch(styles, /\.editor-view #(?:save|discard)-button/);
    assert.doesNotMatch(styles, /display: none !important;\n\}\n\n\.editor-view \.save-state/);
  });
});

function uncommentCss(styles) {
  return styles.replace(/\/\*[\s\S]*?\*\//g, "");
}

function firstCssRuleBody(styles, selector) {
  const uncommented = uncommentCss(styles);
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = uncommented.match(new RegExp(`(?:^|[\\s}])${escaped}\\s*\\{([^}]+)\\}`));
  assert.ok(match, `missing ${selector} rule`);
  return match[1];
}

function cssDeclarations(body) {
  const declarations = {};
  for (const part of body.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    declarations[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
  }
  return declarations;
}

function cssPx(value) {
  if (!value || value === "0") return 0;
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value);
  assert.ok(match, `expected a px length, got ${JSON.stringify(value)}`);
  return Number(match[1]);
}

function boxSidePx(declarations, kind, side) {
  const longhand = declarations[`${kind}-${side}`];
  if (longhand) return cssPx(longhand);
  const inline = side === "left" ? declarations[`${kind}-inline-start`] : null;
  if (inline) return cssPx(inline);
  const shorthand = declarations[kind];
  if (!shorthand) return 0;
  const parts = shorthand.split(/\s+/);
  if (parts.length === 1) return cssPx(parts[0]);
  if (parts.length === 2 || parts.length === 3) {
    return cssPx(side === "left" || side === "right" ? parts[1] : parts[0]);
  }
  const index = { top: 0, right: 1, bottom: 2, left: 3 }[side];
  return cssPx(parts[index]);
}

describe("workspace nav layout contract", () => {
  test("Tasks sections are first-class nav rows, not a nested submenu", () => {
    const styles = readAppCss();
    const html = read("frontend/index.html");

    // Every Tasks destination is a top-level nav button with an icon, level
    // with Newsletter and Calendar.
    for (const [section, label] of [
      ["queue", "Queue"],
      ["workflows", "Cards"],
      ["templates", "Templates"],
      ["recurring", "Recurring"],
    ]) {
      assert.match(
        html,
        new RegExp(
          `class="dk-nav-item workspace-nav-button[^"]*"[^>]*data-tasks-section="${section}"[^>]*>` +
            `[^<]*<span class="dk-nav-item__icon"`,
        ),
        `${label} must be a first-class nav button with an icon`,
      );
      assert.match(html, new RegExp(`</span><span class="dk-nav-item__label">${label}</span></a>`));
    }

    // The markup selects no destination: the route boot script marks the one
    // the address names (route-boot.test.mjs), so a deep link never paints
    // the Queue selected first.
    assert.doesNotMatch(html, /workspace-nav-button[^"]*is-active/);
    assert.match(html, /<h2 class="dk-nav-group__label">Tasks<\/h2>/);

    // The collapsible group and the Artifacts tab are gone from both the
    // markup and the stylesheet.
    assert.doesNotMatch(html, /workspace-nav-submenu|workspace-subnav-button/);
    assert.doesNotMatch(html, /data-tasks-section="artifacts"/);
    assert.doesNotMatch(styles, /workspace-nav-submenu|workspace-subnav-button/);
    assert.doesNotMatch(styles, /workspace-nav-group|workspace-nav-parent/);
    assert.doesNotMatch(styles, /workspace-nav-chevron/);
  });

  test("app CSS never resets the kit select chevron with a background shorthand", () => {
    // The chevron is the kit's select background-image; `background:` on a
    // rule that reaches selects wipes it, leaving a select that reads as a
    // text field. Set background-color instead.
    const stylesDir = path.join(repoRoot, "frontend/src/styles");
    const offenders = [];
    for (const file of readdirSync(stylesDir).filter((name) => name.endsWith(".css"))) {
      for (const decl of extractDeclarations(path.join(stylesDir, file))) {
        if (decl.property === "background" && /(^|[\s,(>+~])select\b/.test(decl.rule)) {
          offenders.push(`${file}: ${decl.rule.replace(/\s+/g, " ").slice(0, 80)}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  test("app CSS never uses a colored single-edge accent", () => {
    const styles = uncommentCss(readAppCss());
    assert.doesNotMatch(
      styles,
      /border-(?:left|top)(?:-width)?:\s*[2-9]px/,
    );
    assert.doesNotMatch(
      styles,
      /box-shadow:\s*inset\s+(?:[1-9]px\s+0|0\s+[1-9]px)/,
    );
    assert.doesNotMatch(
      styles,
      /border-(?:top|left|right|bottom)-color:\s*var\(--(?:dk-(?:danger|warning|success|info|accent)|attention)-/,
    );
    assert.doesNotMatch(styles, /\.(?:home-task-marker|intake-row-marker)\b/);
    assert.match(
      firstCssRuleBody(styles, 'body[data-workspace-view="tasks"] .ops-queue-board'),
      /border:\s*1px solid var\(--dk-border-default\)/,
    );
    assert.doesNotMatch(
      firstCssRuleBody(styles, 'body[data-workspace-view="tasks"] .ops-queue-board'),
      /border-top:/,
    );
  });

  // Unbalanced braces never fail to parse; they silently change what applies.
  // A stylesheet that ends inside an open rule nests whatever is appended
  // after it (the Users page default-assignee picker rendered unstyled that
  // way), and a stray `}` swallows the next rule's selector, so that rule is
  // dropped (the newsletter months and the card tile titles lost their styles
  // that way).
  test("every stylesheet has balanced braces", () => {
    const srcDir = path.join(repoRoot, "frontend/src");
    const blank = (match) => match.replace(/[^\n]/g, " ");
    const problems = readdirSync(srcDir, { recursive: true })
      .filter((file) => file.endsWith(".css"))
      .flatMap((file) => {
        const css = readFileSync(path.join(srcDir, file), "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, blank)
          .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, blank);
        const found = [];
        let depth = 0;
        let line = 1;
        for (const char of css) {
          if (char === "\n") line += 1;
          if (char === "{") depth += 1;
          if (char === "}") {
            if (depth === 0) found.push(`${file}:${line}: stray }`);
            else depth -= 1;
          }
        }
        if (depth > 0) found.push(`${file}: ends inside ${depth} open rule(s)`);
        return found;
      });
    assert.deepEqual(problems, []);
  });
});
