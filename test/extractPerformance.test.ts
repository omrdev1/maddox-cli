// Maddox reads whole minified bundles from live pages. Extraction must stay close to linear in the size of the
// text, however few newlines it has.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractFromContent, colorRoleAt, insideGradient } from "../src/extract.js";

const seconds = (fn: () => void) => {
  const t = performance.now();
  fn();
  return (performance.now() - t) / 1000;
};

test("a 300 kB single-line stylesheet with 20,000 colours is extracted in seconds, not minutes", () => {
  const css = ".a{color:#fff;background:#000}".repeat(10_000);
  let n = 0;
  const took = seconds(() => (n = extractFromContent("bundle.css", css).filter((u) => u.kind === "color").length));
  assert.equal(n, 20_000);
  assert.ok(took < 5, `took ${took.toFixed(1)}s`);
});

test("lines and columns are right on multi-line text, including after many lines", () => {
  const lines = Array.from({ length: 500 }, (_, i) => `.r${i} { color: #123456; }`);
  const usages = extractFromContent("a.css", lines.join("\n")).filter((u) => u.kind === "color");
  assert.equal(usages.length, 500);
  assert.deepEqual([usages[0].line, usages[0].column], [1, 14]);
  assert.deepEqual([usages[499].line, usages[499].column], [500, 16]);
});

test("role and gradient detection read the same context as before on ordinary lines", () => {
  const css = ".a { background: linear-gradient(to right, #111111, #222222); color: #333333; }";
  assert.equal(colorRoleAt(css, css.indexOf("#111111")), "bg");
  assert.equal(insideGradient(css, css.indexOf("#222222")), true);
  assert.equal(colorRoleAt(css, css.indexOf("#333333")), "text");
  assert.equal(insideGradient(css, css.indexOf("#333333")), false);
});

test("on a very long line the role still comes from the property just before the colour", () => {
  const filler = ".x{margin:0}".repeat(2_000); // far more than the look-back window
  const css = `${filler}.y{background:#abcdef}`;
  assert.equal(colorRoleAt(css, css.indexOf("#abcdef")), "bg");
});
