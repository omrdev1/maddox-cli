import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { flattenTokensStudioTree, loadTokensStudioFile } from "../src/tokensStudio.js";

const load = (json: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), "maddox-ts-"));
  try {
    writeFileSync(join(dir, "t.json"), JSON.stringify(json));
    return loadTokensStudioFile(join(dir, "t.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const brand = { value: "#2ee6b8", type: "color", description: "on the token itself" };

test("a plain field in a group (a description, a number, null, a list) is skipped, not walked into forever", () => {
  const tree = { color: { description: "Our colours", order: 3, deprecated: false, note: null, tags: ["a", "b"], brand } };
  assert.deepEqual(flattenTokensStudioTree(tree as never), { "--color-brand": "#2ee6b8" });
});

test("a plain field at the top of a file does not change how its sets are read", () => {
  const sets = { global: { color: { description: "x", brand } }, dark: { color: { ink: { value: "{color.brand}", type: "color" }, paper: { value: "#000000", type: "color" } } } };
  const plain = load(sets);
  assert.equal(plain["--color-brand"], "#2ee6b8");
  assert.equal(plain["--color-paper"], "#000000");
  assert.deepEqual(load({ description: "Exported from Figma", version: 2, ...sets }), plain);
});
