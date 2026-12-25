import assert from "node:assert/strict";
import test from "node:test";
import { openFromRow } from "../src/core/record.js";

// A click target inside a table row whose opener counts its clicks.
function click({ onControl = false, ...event } = {}) {
  const opened = [];
  const row = { querySelector: (selector) => (selector === "[data-opener]" ? { click: () => opened.push(selector) } : null) };
  openFromRow({
    button: 0,
    defaultPrevented: false,
    target: { closest: (selector) => (selector === "tr" ? row : onControl ? {} : null) },
    ...event,
  }, "[data-opener]");
  return opened.length;
}

test("a click anywhere on a table row opens what its opener opens", () => {
  assert.equal(click(), 1);
});

test("a row leaves its own controls, handled clicks and text selection alone", () => {
  assert.equal(click({ onControl: true }), 0);
  assert.equal(click({ defaultPrevented: true }), 0);
  assert.equal(click({ button: 1 }), 0);
  globalThis.getSelection = () => "selected text";
  try {
    assert.equal(click(), 0);
  } finally {
    delete globalThis.getSelection;
  }
});
