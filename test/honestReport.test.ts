// A "no drift" result must not stand for something Maddox never looked at, and text must not be reported as a colour.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit } from "../src/audit.js";
import { checkText, runCheck } from "../src/check.js";
import { extractFromContent } from "../src/extract.js";
import { toMarkdown, summarize } from "../src/format.js";
import { preCommit } from "../src/hook.js";
import type { GroundTruth } from "../src/types.js";

const colours = (src: string, file = "a.tsx") => extractFromContent(file, src).filter((u) => u.kind === "color").map((u) => u.rawValue);

test("an order or issue number is not a colour", () => {
  for (const src of [`{ id: "#1042", customer: "Priya" }`, `<td className="text-sm">#1042</td>`, `<p>Fixes #482 and #1043</p>`, `title: "Order #1042"`])
    assert.deepEqual(colours(src), [], src);
});

test("a colour made only of digits is still a colour where one is expected, and so are plain greys", () => {
  assert.deepEqual(colours(`style={{ color: "#1042" }}`), ["#1042"]);
  assert.deepEqual(colours(`<i className="bg-[#123]" />`), ["#123"]);
  assert.deepEqual(colours(`.a { border: 1px solid #482; }`, "a.css"), ["#482"]);
  assert.deepEqual(colours(`const chart = ["#333", "#000", "#123456"];`), ["#333", "#000", "#123456"]);
  assert.deepEqual(colours(`const c = "#1a2";`), ["#1a2"]);
});

const THEME = "@theme {\n  --color-ink: #111111;\n}\n";
async function project(settings: Record<string, unknown>, source: string, fn: (dir: string) => unknown) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "maddox-honest-")));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "maddox.config.json"), JSON.stringify({ theme: "theme.css", source: "src", ...settings }));
  writeFileSync(join(dir, "theme.css"), THEME);
  writeFileSync(join(dir, "src/a.tsx"), source);
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const truth = (mode?: "flag"): GroundTruth => ({ tokens: { "--color-ink": "#111111" }, motion: [], ...(mode ? { tailwindDefaults: mode } : {}) });
const SIZES = `export const A = <i className="p-[17px] text-[13px] gap-13 bg-ink" />;\n`;

test("sizes that were not checked are counted, and the count goes away when they are", () =>
  project({}, SIZES, async (dir) => {
    assert.equal((await audit(join(dir, "src"), truth())).sizesUnchecked, 3);
    assert.equal((await audit(join(dir, "src"), truth("flag"))).sizesUnchecked, undefined);
  }));

test("check says so next to its result instead of a bare 'no drift'", () =>
  project({}, SIZES, (dir) => {
    const result = runCheck({ file: "src/a.tsx", cwd: dir });
    assert.match(checkText(result), /no drift[^]*3 font sizes and spacing values were not checked[^]*"tailwindDefaults": "flag"/);
    assert.equal(result.status === "checked" && result.sizesUnchecked, 3);
  }));

test("a file with nothing unchecked gets no note", () =>
  project({}, `export const A = <i className="p-4 text-sm bg-ink" />;\n`, (dir) => {
    assert.equal(checkText(runCheck({ file: "src/a.tsx", cwd: dir })), "a.tsx: no drift.");
  }));

const HIDDEN = `export const a = "#ab12cd"; // maddox-ignore\nexport const b = "bg-ink"; // maddox-ignore\n`;

test("values hidden by ignore comments are counted, on-system ones are not", () =>
  project({}, HIDDEN, async (dir) => {
    const result = await audit(join(dir, "src"), truth());
    assert.equal(result.findings.length, 0);
    assert.equal(result.hiddenByIgnore, 1);
    assert.match(checkText(runCheck({ file: "src/a.tsx", cwd: dir })), /1 off-system value is hidden by a maddox-ignore comment/);
  }));

test("the pull request comment carries both notes", () => {
  const md = toMarkdown(summarize([], 1), { sizesUnchecked: 3, hiddenByIgnore: 2 });
  assert.match(md, /3 font sizes and spacing values were not checked/);
  assert.match(md, /2 off-system values are hidden by maddox-ignore comments/);
});

test("a commit that adds an ignore comment passes, but says what it hides", () =>
  project({}, "export const a = 1;\n", (dir) => {
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: dir });
    git("init", "-q"); git("add", "."); git("commit", "-qm", "i");
    writeFileSync(join(dir, "src/a.tsx"), HIDDEN); git("add", ".");
    const out = preCommit({ cwd: dir });
    assert.equal(out.exitCode, 0);
    assert.match(out.output, /src\/a\.tsx|a\.tsx/);
    assert.match(out.output, /1 off-system value is hidden/);
    git("commit", "-qm", "j"); writeFileSync(join(dir, "src/a.tsx"), HIDDEN + "export const c = 2;\n"); git("add", ".");
    assert.equal(preCommit({ cwd: dir }).output, "", "already committed, so not repeated");
  }));
