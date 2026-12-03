import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { BRANDS, PLACEHOLDER_IMAGE, SLIDE_TYPES, LAYOUTS, buildVisualHtml, dataUri, visualAssetNames } from "../src/visuals/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const visualsDir = path.join(here, "../src/visuals");
const fixturesDir = path.join(here, "fixtures/visuals");

// The server-side resolver: engine fonts as data: URIs, every other image as a placeholder.
function resolveAsset(name) {
  if (name.startsWith("fonts/")) return dataUri(readFileSync(path.join(visualsDir, name)), name);
  return PLACEHOLDER_IMAGE;
}

const fixtures = readdirSync(fixturesDir)
  .filter((file) => file.endsWith(".json"))
  .map((file) => {
    const { brand, ...data } = JSON.parse(readFileSync(path.join(fixturesDir, file), "utf8"));
    return { file, data, brand: BRANDS[brand || "alexey"] };
  });

const build = (data, brand = BRANDS.alexey, options = {}) => buildVisualHtml(data, brand, { resolveAsset, ...options });
const errors = (result) => result.issues.filter((issue) => issue.level === "error");
const cover = { type: "cover", title: "A cover" };

describe("visuals engine fixtures", () => {
  test("cover every carousel slide type and every X image layout", () => {
    const slideTypes = new Set(fixtures.flatMap(({ data }) => (data.slides || []).map((s) => s.type)));
    const layouts = new Set(fixtures.flatMap(({ data }) => (data.slides ? [] : data.images || [data]).map((i) => i.layout || "list")));
    assert.deepEqual([...SLIDE_TYPES].filter((t) => !slideTypes.has(t)), []);
    assert.deepEqual(Object.keys(LAYOUTS).filter((l) => !layouts.has(l)), []);
  });

  for (const { file, data, brand } of fixtures) {
    test(`${file} builds a complete page with no errors`, () => {
      const result = build(data, brand);
      assert.deepEqual(errors(result), []);
      const count = (data.slides || data.images || [data]).length;
      assert.equal(result.slides.length, count);
      assert.equal(result.alt.length, count);
      assert.equal((result.html.match(/<section class="slide/g) || []).length, count);
      const markup = result.html.replace(/base64,[\w+/=]+/g, "base64,");
      assert.doesNotMatch(markup, /\{\{|\}\}|undefined|\[object Object\]|NaN/);
      assert.match(result.html, /src: url\("data:font\/woff2;base64,/);
    });
  }

  test("sizes each format", () => {
    const sizes = (data, options) => build(data, BRANDS.alexey, options).slides[0];
    assert.deepEqual(sizes({ slides: [cover] }), { width: 1080, height: 1350 });
    assert.deepEqual(sizes({ slides: [cover] }, { square: true }), { width: 1080, height: 1080 });
    assert.deepEqual(sizes({ images: [{ layout: "cover", resourceTitle: "Hi" }] }), { width: 1350, height: 1080 });
    assert.deepEqual(sizes({ resourceTitle: "Hi", sections: [] }), { width: 1080, height: 1350 });
  });

  test("names every asset it resolves, and nothing reaches the page unresolved", () => {
    const { data, brand } = fixtures.find((f) => f.file === "carousel-reference.json");
    const asked = new Set();
    buildVisualHtml(data, brand, { resolveAsset: (name) => (asked.add(name), resolveAsset(name)) });
    assert.deepEqual([...asked].sort(), visualAssetNames(data, brand).sort());
  });

  test("ships a page script that parses and reports back", () => {
    const { html } = build(fixtures[0].data, fixtures[0].brand);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.doesNotThrow(() => new Function(script));
    assert.match(script, /window\.__visualReady = true/);
    assert.match(script, /type: "visual-report"/);
  });

  test("embeds no avatar photo: brand images go through resolveAsset", () => {
    assert.equal(BRANDS.alexey.author.image, "brands/alexey/avatar.jpg");
    const { html } = build({ resourceTitle: "Hi", sections: [{ heading: "A" }, { heading: "B" }] });
    assert.ok(html.includes(`class="xr-foot-img circle" src="${PLACEHOLDER_IMAGE}"`));
  });
});

describe("visuals engine lint", () => {
  const codes = (result) => errors(result).map((issue) => issue.code);

  test("catches a slide over its word budget", () => {
    const text = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const result = build({ slides: [cover, { type: "statement", text }] });
    assert.ok(errors(result).some((issue) => issue.code === "words" && issue.slide === 2 && /budget for statement is 26/.test(issue.msg)));
  });

  test("catches a field the template does not draw", () => {
    const result = build({ slides: [{ ...cover, subtitel: "typo" }] });
    assert.ok(errors(result).some((issue) => issue.code === "unrendered" && /"subtitel"/.test(issue.msg)));
  });

  test("catches a trailing period in a title", () => {
    const result = build({ resourceTitle: "Agents need review.", sections: [{ heading: "A" }, { heading: "B" }] });
    assert.ok(errors(result).some((issue) => issue.code === "design" && /drop the period/.test(issue.msg)));
    assert.deepEqual(codes(build({ resourceTitle: "Agents need review. Always.", sections: [{ heading: "A" }, { heading: "B" }] })), []);
  });

  test("catches unknown types, layouts and icons", () => {
    assert.ok(codes(build({ slides: [cover, { type: "carousel-magic" }] })).includes("type"));
    assert.ok(codes(build({ layout: "mosaic" })).includes("type"));
    const result = build({ slides: [cover, { type: "steps", title: "Go", items: [{ title: "A", icon: "no-such-icon" }, "B"] }] });
    assert.ok(errors(result).some((issue) => issue.code === "icon" && /no-such-icon/.test(issue.msg)));
  });

  test("catches placeholders, links, item counts and a missing cover", () => {
    assert.ok(codes(build({ slides: [{ ...cover, title: "Hello {{name}}" }] })).includes("placeholder"));
    assert.ok(codes(build({ resourceTitle: "See www.example.com", sections: [{ heading: "A" }, { heading: "B" }] })).includes("link"));
    assert.ok(codes(build({ layout: "checklist", items: ["only one"] })).includes("items"));
    assert.ok(codes(build({ slides: [{ type: "statement", text: "Hi" }] })).includes("cover"));
  });

  test("catches the account owner shown twice", () => {
    const result = build({ slides: [cover, { type: "quote", quote: "Hi", author: "Alexey Grigorev" }] });
    assert.ok(errors(result).some((issue) => /already in the header/.test(issue.msg)));
  });

  test("checks brand contrast", () => {
    const dim = structuredClone(BRANDS.dtc);
    dim.themes.light.ink = "#EEEEEE";
    assert.ok(codes(build({ slides: [cover] }, dim)).includes("contrast"));
  });

  test("escapes text so JSON cannot inject markup", () => {
    const { html } = build({ slides: [{ ...cover, title: "<img src=x onerror=alert(1)>" }] });
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });
});
