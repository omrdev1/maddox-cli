import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateSource } from "../src/lensLocate.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "maddox-locate-"));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}
const done = (root: string) => rmSync(root, { recursive: true, force: true });

test("finds the line holding the element's classes and reports the literal value on it", () => {
  const root = project({
    "src/Hero.tsx": `export function Hero() {\n  return <button className="btn px-4 bg-[#2563ec]">Go</button>;\n}\n`,
    "src/Other.tsx": `export const x = <div className="card">hi</div>;\n`,
  });
  try {
    const [first] = locateSource(root, { classes: ["btn", "px-4", "bg-[#2563ec]"], values: ["rgb(37, 99, 236)"] });
    assert.equal(first.file, "src/Hero.tsx");
    assert.equal(first.line, 2);
    assert.equal(first.confidence, "classes");
    assert.equal(first.literal, "#2563ec");
  } finally {
    done(root);
  }
});

test("falls back to a value match, and says it is only a value match", () => {
  const root = project({ "src/theme-ish.css": `.a { color: #2563ec; }\n.b { color: #111; }\n` });
  try {
    const found = locateSource(root, { classes: [], values: ["rgb(37, 99, 236)"] });
    assert.equal(found.length, 1);
    assert.deepEqual([found[0].file, found[0].line, found[0].confidence, found[0].literal], ["src/theme-ish.css", 1, "value", "#2563ec"]);
  } finally {
    done(root);
  }
});

test("matches a px value inside a Tailwind arbitrary class", () => {
  const root = project({ "src/A.tsx": `const c = "p-[19px] text-sm";\n` });
  try {
    const [hit] = locateSource(root, { classes: [], values: ["19px"] });
    assert.deepEqual([hit.line, hit.literal], [1, "19px"]);
  } finally {
    done(root);
  }
});

test("a class match without the literal on that line still reports the line, with the computed value as literal", () => {
  const root = project({ "src/B.tsx": `export const b = <p className="lead">x</p>;\n` });
  try {
    const [hit] = locateSource(root, { classes: ["lead"], values: ["16px"] });
    assert.deepEqual([hit.confidence, hit.literal], ["classes", "16px"]);
  } finally {
    done(root);
  }
});

test("classes need to all be present, whole-word, to count as a class match", () => {
  const root = project({ "src/C.tsx": `const a = "btn-large";\nconst b = "btn other";\n` });
  try {
    const found = locateSource(root, { classes: ["btn", "primary"], values: [] });
    assert.equal(found.length, 0, "btn-large is not btn, and primary is missing");
  } finally {
    done(root);
  }
});

test("skips node_modules, symlinks, big files and anything outside the project", () => {
  const outside = mkdtempSync(join(tmpdir(), "maddox-locate-out-"));
  writeFileSync(join(outside, "leak.css"), `.x { color: #2563ec; }\n`);
  const root = project({
    "node_modules/pkg/index.css": `.x { color: #2563ec; }\n`,
    "src/big.css": `.x { color: #2563ec; }\n` + "a".repeat(600_000),
  });
  try {
    symlinkSync(join(outside, "leak.css"), join(root, "src/link.css"));
    symlinkSync(outside, join(root, "src/linkdir"));
    assert.deepEqual(locateSource(root, { classes: [], values: ["#2563ec"] }), []);
  } finally {
    done(root);
    done(outside);
  }
});

test("returns at most five candidates, best first", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 8; i++) files[`src/f${i}.css`] = `.a { color: #2563ec; }\n`;
  files["src/best.tsx"] = `export const x = <i className="one two">#2563ec</i>;\n`;
  const root = project(files);
  try {
    const found = locateSource(root, { classes: ["one", "two"], values: ["#2563ec"] });
    assert.equal(found.length, 5);
    assert.equal(found[0].file, "src/best.tsx");
  } finally {
    done(root);
  }
});
