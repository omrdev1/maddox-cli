// A fix must keep a Tailwind class a class. In strict mode, 0.14.0 to 0.15.5 replaced classes that already matched the
// theme (`text-white`) with a bare `var(--color-white)`, which is not a class, and lost the variant and opacity.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractFromContent } from "../src/extract.js";
import { diffUsages } from "../src/diff.js";
import { attachSuggestions, isSafeReplacement } from "../src/suggestFix.js";
import { applyFixes } from "../src/applyFixes.js";
import { agentMessage, claudeCodeHook, preCommit } from "../src/hook.js";
import { toJson, toMarkdown, toText, summarize } from "../src/format.js";
import type { Finding, GroundTruth } from "../src/types.js";

// `white` and `red-500` are names Tailwind has too. `danger` is close to Tailwind's red-600, which the theme lacks.
const TOKENS = {
  "--color-white": "#ffffff", "--color-red-500": "#ef4444", "--color-brand": "#2ee6b8", "--color-danger": "#e7000c",
  "--spacing-4": "1rem", "--spacing-6": "1.5rem", "--text-sm": "0.875rem", "--text-base": "1rem",
};
const strict = (tokens: Record<string, string> = TOKENS): GroundTruth => ({ tokens, motion: [], tailwindDefaults: "flag" });
const findingsFor = (content: string, file = "a.tsx", truth = strict()) => attachSuggestions(diffUsages(extractFromContent(file, content), truth));

function applyTo(content: string, file = "a.tsx", truth = strict()) {
  const dir = mkdtempSync(join(tmpdir(), "maddox-class-"));
  try {
    writeFileSync(join(dir, file), content);
    const result = applyFixes(dir, findingsFor(content, file, truth));
    return { result, after: readFileSync(join(dir, file), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const UTILITIES = [
  "bg", "text", "border", "border-t", "border-r", "border-b", "border-l", "border-x", "border-y", "border-s", "border-e", "ring", "ring-offset",
  "outline", "decoration", "accent", "caret", "fill", "stroke", "shadow", "divide", "placeholder", "from", "via", "to",
];
const SHAPES = ["C", "hover:C", "dark:md:hover:C", "group-hover/item:C", "data-[state=open]:C", "[&_p]:C", "!C", "hover:!C", "C!", "C/50", "hover:C/50", "C/[.5]", "C/50!"];

test("the reported case: classes that match the theme are left exactly as they are", () => {
  const line = 'export const A = () => <div className="bg-brand text-white hover:bg-red-500 border-white/50" />;\n';
  const { result, after } = applyTo(line);
  assert.equal(after, line);
  assert.equal(result.applied.length, 0);
  assert.ok(findingsFor(line).every((f) => f.severity === "match" && f.suggestion === undefined));
});

test("every colour utility, variant, opacity and important marker: a matching class is never touched", () => {
  for (const name of ["white", "red-500"]) {
    const classes = UTILITIES.flatMap((u) => SHAPES.map((shape) => shape.replace("C", `${u}-${name}`)));
    const content = classes.map((c) => `<i className="${c}" />`).join("\n");
    assert.equal(applyTo(content).after, content);
    assert.ok(findingsFor(content).length >= classes.length);
    assert.ok(findingsFor(content).every((f) => f.suggestion === undefined));
  }
});

test("every colour utility, variant, opacity and important marker: a near miss only has its colour name changed", () => {
  for (const u of UTILITIES) {
    const lines = SHAPES.map((shape) => `<i className="${shape.replace("C", `${u}-red-600`)}" />`);
    assert.equal(applyTo(lines.join("\n")).after, lines.join("\n").replaceAll("red-600", "danger"), u);
  }
});

test("a colour name inside a variant is not the part that changes", () => {
  assert.equal(applyTo('<i className="peer-red-600:bg-red-600" />').after, '<i className="peer-red-600:bg-danger" />');
});

test("cn(), clsx(), template strings and @apply: classes stay classes", () => {
  const tsx = [
    'cn("text-white bg-red-600", open && "hover:bg-red-600/70 border-white/50")',
    'clsx({ "bg-red-500": on, "text-red-600": !on })',
    "`p-4 ${on ? 'bg-red-600' : 'text-white'} text-sm`",
  ].join("\n");
  assert.equal(applyTo(tsx).after, tsx.replaceAll("red-600", "danger"));
  const css = ".card {\n  @apply bg-red-600 text-white hover:border-red-600/50 p-4;\n  @apply bg-red-500!;\n}\n";
  assert.equal(applyTo(css, "a.css").after, css.replaceAll("red-600", "danger"));
});

test("a palette name in a file path or a CSS selector is not a class to rewrite", () => {
  const tsx = '<img src="/img/bg-red-600.png" /><a href="/bg-red-600/x" />';
  assert.equal(applyTo(tsx).after, tsx);
  const css = ".bg-red-600 { top: 0 }\n.hover\\:bg-red-600:hover { top: 0 }\n";
  assert.equal(applyTo(css, "a.css").after, css);
});

test("spacing, font-size and arbitrary-value classes keep their utility and brackets", () => {
  const cases: [string, string][] = [
    ["p-4 text-sm gap-6", "p-4 text-sm gap-6"],
    ["p-[17px]", "p-[length:var(--spacing-4)]"],
    ["hover:mt-[17px]!", "hover:mt-[length:var(--spacing-4)]!"],
    ["-mt-4.5", "-mt-4"],
    ["md:gap-x-4.5", "md:gap-x-4"],
    ["text-[15px]/6", "text-[length:var(--text-sm)]/6"],
    ["bg-[#2ee6b9]/50", "bg-[color:var(--color-brand)]/50"],
    ["shadow-[0_0_0_1px_#2ee6b9]", "shadow-[0_0_0_1px_var(--color-brand)]"],
    ["bg-(--color-brand) text-[var(--color-white)]", "bg-(--color-brand) text-[var(--color-white)]"],
  ];
  for (const [from, to] of cases) assert.equal(applyTo(`<i className="${from}" />`).after, `<i className="${to}" />`);
});

test("--apply-fixes never touches a value that already matches, in either mode", () => {
  const line = '<i className="p-[16px] bg-[#2ee6b8]" style={{ color: "#ffffff", fontSize: "14px", padding: 16 }} />';
  assert.equal(applyTo(line).after, line);
  assert.equal(applyTo(line, "a.tsx", { tokens: TOKENS, motion: [] }).after, line);
});

test("a gradient whose stops would become one token is held, also when one stop already matches", () => {
  const css = ".a { background: linear-gradient(#2ee6b8, #2ee6b9); }";
  const { result, after } = applyTo(css, "a.css");
  assert.equal(after, css);
  assert.deepEqual(result.held.map((h) => h.reason), ["gradient"]);
});

test("a token whose name means something else to the utility is not offered", () => {
  for (const [name, cls] of [["base", "text"], ["center", "text"], ["cover", "bg"], ["none", "shadow"], ["t", "border"], ["2", "decoration"]]) {
    const [f] = findingsFor(`<i className="${cls}-red-600" />`, "a.tsx", strict({ [`--color-${name}`]: "#e7000c" }));
    assert.equal(f.severity, "near-miss", name);
    assert.equal(f.suggestion, undefined, `${cls}-${name}`);
  }
});

test("isSafeReplacement: a class only for a class, a value only for a value", () => {
  for (const [from, to] of [["hover:bg-red-600/70", "hover:bg-danger/70"], ["p-4.5", "p-4"], ["#fff", "var(--color-white)"], ["#fff", "color:var(--color-white)"], ["15", '"var(--text-sm)"'], ["17px", "calc(var(--spacing)*4)"], ["1.2px", "1px"]]) {
    assert.equal(isSafeReplacement(from, to), true, `${from} -> ${to}`);
  }
  for (const [from, to] of [
    ["text-white", "var(--color-white)"], ["text-white", "text-[var(--color-white)]"], ["hover:bg-red-600", "bg-danger"], ["bg-red-600/70", "bg-danger"],
    ["bg-red-600", "text-danger"], ["bg-red-600", "bg-danger text-white"], ["p-4.5", "calc(var(--spacing)*4)"], ["#fff", "bg-white"], ["17px", "p-4"], ["var(--a)", "var(--b)"], ["#fff", "var(--bad name)"],
  ]) {
    assert.equal(isSafeReplacement(from, to), false, `${from} -> ${to}`);
  }
});

test("applyFixes refuses an unsafe finding even when a caller built it by hand", () => {
  const dir = mkdtempSync(join(tmpdir(), "maddox-class-"));
  try {
    const line = '<i className="text-white bg-red-600" />';
    writeFileSync(join(dir, "a.tsx"), line);
    const base = { file: "a.tsx", line: 1, kind: "color" as const, nearestToken: "--color-white" };
    const bad: Finding[] = [
      { ...base, rawValue: "text-white", severity: "near-miss", suggestion: "var(--color-white)" },
      { ...base, rawValue: "text-white", literal: "text-white", column: 15, severity: "match", suggestion: "text-brand" },
    ];
    const result = applyFixes(dir, bad);
    assert.equal(readFileSync(join(dir, "a.tsx"), "utf8"), line);
    assert.equal(result.applied.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every report and message an agent reads: no class is ever paired with a bare var()", () => {
  const code = '<i className="text-white hover:bg-red-500 border-white/50 bg-red-600 p-4.5 to-red-600/20" />';
  const all = findingsFor(code);
  const summary = summarize(all, 1);
  const dir = mkdtempSync(join(tmpdir(), "maddox-class-"));
  try {
    writeFileSync(join(dir, "maddox.config.json"), '{"theme":"t.css","tailwindDefaults":"flag"}');
    writeFileSync(join(dir, "t.css"), `@theme { ${Object.entries(TOKENS).map(([k, v]) => `${k}: ${v};`).join(" ")} }`);
    writeFileSync(join(dir, "a.tsx"), code);
    const git = (args: string[]) => (args[0] === "rev-parse" ? dir : args[0] === "diff" ? "a.tsx\0" : args[1] === ":a.tsx" ? code : null);
    const hook = claudeCodeHook(JSON.stringify({ tool_name: "Write", cwd: dir, tool_input: { file_path: join(dir, "a.tsx") } }), { git });
    const outputs = [toJson(summary), toText(summary), toMarkdown(summary, {}), agentMessage("a.tsx", all), JSON.stringify(hook), preCommit({ cwd: dir, git }).output];
    for (const text of outputs) {
      assert.ok(text.includes("bg-danger"), text.slice(0, 80));
      assert.doesNotMatch(text, /var\(--/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- a varied sample, checked by rule rather than by example ----

test("general: changed classes are still classes, a second run changes nothing, and other lines are byte for byte the same", () => {
  const names = ["white", "red-500", "red-600", "brand", "zinc-700"];
  const lines: string[] = ["import x from 'y';\r", "  \t// text-white in a comment", ""];
  let n = 0;
  for (const u of UTILITIES) {
    for (const shape of SHAPES) {
      const cls = shape.replace("C", `${u}-${names[n % names.length]}`);
      const other = ["p-4", "p-4.5", "mt-[17px]", "text-[15px]", "gap-13", "bg-[#2ee6b9]", "flex", "-mt-4.5"][n % 8];
      lines.push([`<i className="${cls} ${other}" />`, `cn("${other}", on && "${cls}")`, `const c = \`${cls} \${x} ${other}\`;`, `<i className="${other}" style={{ color: "#2ee6b9", padding: 17 }} />`][n % 4]);
      n++;
    }
  }
  const before = lines.join("\n");
  const { after } = applyTo(before);
  const findings = findingsFor(before);
  const drifted = new Set(findings.filter((f) => f.severity === "near-miss").map((f) => f.line));
  const a = before.split("\n");
  const b = after.split("\n");
  assert.equal(b.length, a.length);
  // A class: variants, utility, then a plain name or a bracket holding a value. Never a bare var().
  const CLASS = /^(?:(?:[\w/-]|\[[^\]\s]*\])+:)*!?-?[a-z]+(?:-[\w.]+)*(?:-\[(?:color:|length:)?(?:var\(--[\w-]+\)|calc\(var\(--spacing\)\*[\d.]+\)|#\w+|[\d.]+px)\])?(?:\/(?:\d+|\[[\d.]+\]))?!?$/;
  let changed = 0;
  b.forEach((line, i) => {
    if (!drifted.has(i + 1)) return assert.equal(line, a[i], `line ${i + 1} has nothing to fix`);
    if (line !== a[i]) changed++;
    for (const [, list] of line.matchAll(/(?:className=|cn\(|&& |= )["`]([^"`]*)["`]/g)) {
      for (const cls of list.split(/\s+/).filter((c) => c && !c.startsWith("${"))) assert.match(cls, CLASS, line);
    }
  });
  assert.ok(changed > 100, `only ${changed} lines changed`);
  assert.equal(applyTo(after).after, after, "a second run changes nothing");
});
