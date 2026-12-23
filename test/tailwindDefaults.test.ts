// Tailwind's default palette (`bg-red-500`) is only "on system" if your theme defines it. These tests cover
// extraction of palette classes, the ignore/flag modes, suggestions, the advisory count and hostile input.
// They import only the shared engine files, so maddox-engine runs the same file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractFromContent } from "../src/extract.js";
import { diffUsages, countIgnoredTailwindDefaults } from "../src/diff.js";
import { attachSuggestions } from "../src/suggestFix.js";
import { suggestTokens } from "../src/suggestTokens.js";
import { audit } from "../src/audit.js";
import type { GroundTruth } from "../src/types.js";

const truth = (tokens: Record<string, string>, tailwindDefaults?: "ignore" | "flag"): GroundTruth => ({
  tokens,
  motion: [],
  ...(tailwindDefaults ? { tailwindDefaults } : {}),
});
const BRAND_BLUE = { "--color-brand": "#2563eb", "--color-gray-950": "#0a0a0b" };

// ---- extraction -----------------------------------------------------------------------------------------

test("palette utilities are extracted with their variants and opacity", () => {
  const src = `<div className="bg-red-500 text-white hover:bg-amber-300/90 dark:md:border-zinc-700 from-sky-500 ring-offset-black" />`;
  const usages = extractFromContent("a.tsx", src).filter((u) => u.paletteClass);
  assert.deepEqual(
    usages.map((u) => [u.rawValue, u.tokenRef]),
    [
      ["bg-red-500", "--color-red-500"],
      ["text-white", "--color-white"],
      ["hover:bg-amber-300/90", "--color-amber-300"],
      ["dark:md:border-zinc-700", "--color-zinc-700"],
      ["from-sky-500", "--color-sky-500"],
      ["ring-offset-black", "--color-black"],
    ]
  );
  assert.ok(usages.every((u) => u.kind === "token" && u.line === 1 && typeof u.column === "number"));
});

test("things that look like palette classes but are not are left alone", () => {
  const src = [
    `<div className="bg-brand text-sm bg-red bg-transparent text-current bg-[#fff] text-white-space border-redish-500 my-bg-red-500 bg-red-5000 bg-red-500x" />`,
  ].join("\n");
  assert.deepEqual(extractFromContent("a.tsx", src).filter((u) => u.paletteClass), []);
});

test("palette classes in comments are skipped and maddox-ignore works", () => {
  const src = [
    `// bg-red-500 in a comment`,
    `/* text-blue-600 */`,
    `const a = "bg-red-500"; // maddox-ignore: demo`,
    `const b = "bg-green-500";`,
  ].join("\n");
  const usages = extractFromContent("a.ts", src).filter((u) => u.paletteClass);
  assert.deepEqual(usages.map((u) => [u.rawValue, u.line]), [["bg-green-500", 4]]);
});

test("@apply in CSS is a palette usage too", () => {
  const usages = extractFromContent("a.css", ".btn { @apply bg-blue-600 text-white; }").filter((u) => u.paletteClass);
  assert.deepEqual(usages.map((u) => u.rawValue), ["bg-blue-600", "text-white"]);
});

// ---- diff: ignore mode (the default) is exactly today's behaviour ----------------------------------------

test("by default a palette class is not reported, whether or not the theme names it", () => {
  const usages = extractFromContent("a.tsx", `<i className="bg-red-500 bg-gray-950" />`);
  assert.deepEqual(diffUsages(usages, truth(BRAND_BLUE)), []);
  assert.deepEqual(diffUsages(usages, truth(BRAND_BLUE, "ignore")), []);
});

test("by default a var() reference to a Tailwind colour the theme lacks is still dropped", () => {
  const usages = extractFromContent("a.css", ".x { color: var(--color-amber-400); }");
  assert.deepEqual(diffUsages(usages, truth(BRAND_BLUE)), []);
});

// ---- diff: flag mode -------------------------------------------------------------------------------------

test("flag mode: a default colour far from every theme colour is unrecognized, with no nearest token", () => {
  const usages = extractFromContent("a.tsx", `<i className="bg-red-500" />`);
  const [f, ...rest] = diffUsages(usages, truth(BRAND_BLUE, "flag"));
  assert.equal(rest.length, 0);
  assert.equal(f.severity, "unrecognized");
  assert.equal(f.origin, "tailwind-default");
  assert.equal(f.defaultToken, "--color-red-500");
  assert.equal(f.rawValue, "bg-red-500");
  assert.equal(f.kind, "color");
  assert.ok(!("nearestToken" in f));
});

test("flag mode: a default colour close to a theme colour is a near-miss pointing at it", () => {
  const usages = extractFromContent("a.tsx", `<i className="bg-red-500" />`);
  const [f] = diffUsages(usages, truth({ "--color-danger": "#fb2c37" }, "flag"));
  assert.equal(f.severity, "near-miss");
  assert.equal(f.nearestToken, "--color-danger");
});

test("flag mode: a theme colour with the same value as the default is still a near-miss, because the class names a default", () => {
  const usages = extractFromContent("a.tsx", `<i className="bg-red-500" />`);
  const [f] = diffUsages(usages, truth({ "--color-danger": "oklch(63.7% 0.237 25.331)" }, "flag"));
  assert.equal(f.severity, "near-miss");
  assert.equal(f.nearestToken, "--color-danger");
});

test("flag mode: a palette name the theme defines is a match, whatever its value", () => {
  const usages = extractFromContent("a.tsx", `<i className="bg-gray-950 hover:bg-gray-950/50" />`);
  const findings = diffUsages(usages, truth(BRAND_BLUE, "flag"));
  assert.deepEqual(findings.map((f) => [f.severity, f.nearestToken]), [
    ["match", "--color-gray-950"],
    ["match", "--color-gray-950"],
  ]);
  assert.ok(findings.every((f) => f.origin === undefined));
});

test("flag mode: a compiled var() reference to a default the theme lacks is reported", () => {
  const usages = extractFromContent("a.css", ".x { color: var(--color-amber-400); }");
  const [f] = diffUsages(usages, truth(BRAND_BLUE, "flag"));
  assert.equal(f.severity, "unrecognized");
  assert.equal(f.origin, "tailwind-default");
  assert.equal(f.rawValue, "var(--color-amber-400)");
});

test("flag mode: references to anything else that is not a theme token are still dropped", () => {
  const usages = extractFromContent("a.css", ".x { color: var(--tw-ring-color); background: var(--something-else); }");
  assert.deepEqual(diffUsages(usages, truth(BRAND_BLUE, "flag")), []);
});

// ---- the advisory count ----------------------------------------------------------------------------------

test("countIgnoredTailwindDefaults counts default colours the theme lacks, and nothing else", () => {
  const usages = extractFromContent(
    "a.tsx",
    `<i className="bg-red-500 text-white bg-gray-950 bg-brand" style={{ color: "var(--color-amber-400)" }} />`
  );
  // red-500, white and the var() reference; gray-950 is in the theme and bg-brand is not a palette name
  assert.equal(countIgnoredTailwindDefaults(usages, truth(BRAND_BLUE)), 3);
});

// ---- suggestions -----------------------------------------------------------------------------------------

test("a near-miss palette class gets a class suggestion that keeps variants and opacity", () => {
  const usages = extractFromContent("a.tsx", `<i className="hover:bg-red-500/70 text-red-500" />`);
  const findings = diffUsages(usages, truth({ "--color-danger": "#fb2c37" }, "flag"));
  attachSuggestions(findings);
  assert.deepEqual(findings.map((f) => f.suggestion), ["hover:bg-danger/70", "text-danger"]);
});

test("an unrecognized palette class gets no suggestion", () => {
  const findings = diffUsages(extractFromContent("a.tsx", `<i className="bg-red-500" />`), truth(BRAND_BLUE, "flag"));
  attachSuggestions(findings);
  assert.equal(findings[0].suggestion, undefined);
});

// ---- wiring: audit(), output, config ---------------------------------------------------------------------

function withProject(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "maddox-tw-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "Card.tsx"), `export const C = () => <div className="bg-red-500 p-4" />;\n`);
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("audit() in ignore mode reports no finding but counts what it ignored", () =>
  withProject(async (dir) => {
    const result = await audit(join(dir, "src"), truth(BRAND_BLUE));
    assert.deepEqual(result.findings, []);
    assert.equal(result.tailwindDefaultsIgnored, 1);
  }));

test("audit() in ignore mode counts files exactly as before: a file with only palette classes is not a scanned file", () =>
  withProject(async (dir) => {
    const result = await audit(join(dir, "src"), truth(BRAND_BLUE));
    assert.equal(result.filesScanned, 0);
  }));

test("audit() in flag mode counts a file whose palette classes were checked", () =>
  withProject(async (dir) => {
    const result = await audit(join(dir, "src"), truth(BRAND_BLUE, "flag"));
    assert.equal(result.filesScanned, 1);
  }));

test("audit() in flag mode reports the finding and has nothing ignored", () =>
  withProject(async (dir) => {
    const result = await audit(join(dir, "src"), truth(BRAND_BLUE, "flag"));
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].origin, "tailwind-default");
    assert.ok(!result.tailwindDefaultsIgnored);
  }));

// ---- a tinted default is only pointed at a colour of a similar hue ----------------------------------------
// `bg-red-50` is a few RGB steps from near-white, but an error box must never be "fixed" to a sidebar grey.

const only = (cls: string, tokens: Record<string, string>) => {
  const findings = diffUsages(extractFromContent("a.tsx", `<i className="${cls}" />`), truth(tokens, "flag"));
  attachSuggestions(findings);
  return findings[0];
};

test("a red tint is not suggested as a near-white grey", () => {
  const f = only("bg-red-50", { "--color-sidebar": "oklch(0.985 0 0)" });
  assert.equal(f.severity, "unrecognized");
  assert.ok(!("nearestToken" in f));
  assert.equal(f.suggestion, undefined);
});

test("a green tint is not suggested as a pink one, however close their values", () => {
  const f = only("bg-green-50", { "--color-error-surface": "#fef2f2" });
  assert.equal(f.severity, "unrecognized");
  assert.ok(!("nearestToken" in f));
});

test("a red tint is still suggested as a red tint of the theme's own", () => {
  const f = only("bg-red-50", { "--color-sidebar": "#fafafa", "--color-error-surface": "#fdf1f1" });
  assert.equal(f.severity, "near-miss");
  assert.equal(f.nearestToken, "--color-error-surface");
  assert.equal(f.suggestion, "bg-error-surface");
});

test("a grey default is still suggested as a near-identical theme grey", () => {
  const f = only("bg-gray-50", { "--color-sidebar": "#fafafa" });
  assert.equal(f.severity, "near-miss");
  assert.equal(f.nearestToken, "--color-sidebar");
});

test("plain black and white are reported but never auto-fixed to a themed colour", () => {
  // A backdrop in black must not become `primary`, which turns light in dark mode.
  for (const [cls, tokens] of [
    ["bg-black/80", { "--color-primary": "#050505" }],
    ["text-white", { "--color-card": "#fefefe" }],
  ] as const) {
    const f = only(cls, tokens);
    assert.equal(f.severity, "near-miss", cls);
    assert.equal(f.suggestion, undefined, cls);
  }
});

// ---- suggested new tokens --------------------------------------------------------------------------------

test("--suggest-tokens never proposes a token whose value is a class name", () => {
  const src = `<i className="${"bg-red-500 text-white ".repeat(8)}" /><b style={{ color: "#123456" }} />${' <b style={{ color: "#123456" }} />'.repeat(4)}`;
  const findings = diffUsages(extractFromContent("a.tsx", src), truth(BRAND_BLUE, "flag"));
  attachSuggestions(findings);
  const result = suggestTokens(findings, BRAND_BLUE, { minUses: 3 });
  // A new token name would not change what `text-white` resolves to, so Tailwind defaults are left out;
  // an ordinary colour used as often is still suggested.
  assert.deepEqual(result.tokens.map((t) => t.value), ["#123456"]);
});

// ---- hostile input ---------------------------------------------------------------------------------------
// Maddox reads untrusted files and live pages, so the class matcher must stay linear on pathological text.

function seconds(fn: () => void): number {
  const t = performance.now();
  fn();
  return (performance.now() - t) / 1000;
}

test("a long chain of variant-like segments does not blow up", () => {
  assert.ok(seconds(() => extractFromContent("a.css", "a:".repeat(60_000) + "zzz")) < 2);
  assert.ok(seconds(() => extractFromContent("a.css", "hover:".repeat(40_000) + "bg-")) < 2);
});

test("a long chain of palette classes joined by colons does not blow up, and every one is found", () => {
  const chain = "bg-red-500:".repeat(20_000);
  let found = 0;
  assert.ok(seconds(() => (found = extractFromContent("a.css", chain).filter((u) => u.paletteClass).length)) < 2);
  assert.equal(found, 20_000);
});

test("only a handful of stacked variants are read back, so a long chain cannot make the literal huge", () => {
  const [u] = extractFromContent("a.css", "x:".repeat(30) + "bg-red-500").filter((c) => c.paletteClass);
  assert.ok(u.rawValue.length <= 6 * 2 + "bg-red-500".length);
  assert.ok(u.rawValue.endsWith("bg-red-500"));
});

// ---- Tailwind's default type and spacing scales ---------------------------------------------------------------
// A Tailwind project that declares no type or spacing steps still has a scale: Tailwind's own. In `flag` mode an
// arbitrary `px-[18px]` or `text-[12.5px]` is judged against it. Without `flag`, nothing about them is judged.

const SCALE_SRC = `<div className="px-[16px] py-[18px] text-[14px] text-[12.5px] gap-[10px]" />`;
const judge = (tokens: Record<string, string>, mode?: "ignore" | "flag") =>
  diffUsages(extractFromContent("a.tsx", SCALE_SRC), truth(tokens, mode));
const sev = (findings: ReturnType<typeof judge>, raw: string) => findings.find((f) => f.rawValue === raw)?.severity;

test("flag mode judges spacing and font sizes against Tailwind's defaults when the theme declares none", () => {
  const f = judge(BRAND_BLUE, "flag");
  assert.equal(sev(f, "16px"), "match");     // px-4
  assert.equal(sev(f, "14px"), "match");     // text-sm
  assert.equal(sev(f, "10px"), "match");     // gap-2.5, a half step on the default scale
  assert.notEqual(sev(f, "18px"), "match");  // between px-4 and px-5
  assert.notEqual(sev(f, "12.5px"), "match"); // between text-xs and text-sm
  assert.ok(f.filter((x) => x.severity !== "match").every((x) => x.nearestToken !== undefined));
});

test("without flag, spacing and font sizes are not judged when the theme declares no scale (unchanged)", () => {
  assert.deepEqual(judge(BRAND_BLUE, "ignore").map((f) => f.kind), []);
  assert.deepEqual(judge(BRAND_BLUE).map((f) => f.kind), []);
});

test("a theme that declares its own type steps keeps its own, Tailwind's are not added", () => {
  const f = judge({ ...BRAND_BLUE, "--text-body": "17px" }, "flag");
  assert.notEqual(sev(f, "14px"), "match"); // text-sm would have matched
  assert.equal(sev(f, "16px"), "match");    // spacing is still the default scale: it declared no spacing steps
});

test("a theme that declares its own spacing steps keeps its own", () => {
  const f = judge({ ...BRAND_BLUE, "--spacing-3": "12px" }, "flag");
  assert.notEqual(sev(f, "16px"), "match"); // px-4 would have matched
  assert.equal(sev(f, "14px"), "match");    // type is still the default scale
});

test("the fix for a default spacing step uses Tailwind's real variable, not a made-up --spacing-4", () => {
  const f = attachSuggestions(judge(BRAND_BLUE, "flag"));
  const fix = (raw: string) => f.find((x) => x.rawValue === raw)?.suggestion;
  assert.equal(fix("18px"), "length:calc(var(--spacing)*4)");   // nearest step is 4 (16px)
  assert.equal(fix("12.5px"), "length:var(--text-xs)");           // --text-xs is a real Tailwind variable
});

test("a theme's own spacing step is still suggested as var(--name)", () => {
  const f = attachSuggestions(judge({ ...BRAND_BLUE, "--spacing-3": "12px", "--spacing-5": "20px" }, "flag"));
  assert.equal(f.find((x) => x.rawValue === "18px")?.suggestion, "length:var(--spacing-5)");
});

// ---- spacing classes between Tailwind's named steps ------------------------------------------------------------

const classFindings = (tokens: Record<string, string>, source: string, mode?: "ignore" | "flag") =>
  attachSuggestions(diffUsages(extractFromContent("a.tsx", source), truth(tokens, mode)));

test("flag mode reports a spacing class between the named steps, with the nearest class as the fix", () => {
  const f = classFindings(BRAND_BLUE, `<div className="p-4.5 md:mt-0.75 gap-x-13 px-4 py-2.5 mb-px -mt-4.5" />`, "flag");
  assert.deepEqual(f.map((x) => [x.rawValue, x.kind, x.severity, x.suggestion]), [
    ["p-4.5", "spacing", "near-miss", "p-4"],
    ["mt-0.75", "spacing", "near-miss", "mt-0.5"],
    ["gap-x-13", "spacing", "unrecognized", undefined],
  ]);
});

test("without flag, spacing classes are not judged (unchanged)", () => {
  assert.deepEqual(classFindings(BRAND_BLUE, `<div className="p-4.5 gap-13" />`), []);
  assert.deepEqual(classFindings(BRAND_BLUE, `<div className="p-4.5 gap-13" />`, "ignore"), []);
});

test("a spacing class is still judged when the theme declares a step of its own, and matches if it equals one", () => {
  assert.equal(classFindings({ ...BRAND_BLUE, "--spacing-11x": "11px" }, `<i className="p-5.5" />`, "flag")[0]?.severity, "near-miss");
  assert.equal(classFindings({ ...BRAND_BLUE, "--spacing-card": "18px" }, `<i className="p-4.5" />`, "flag")[0]?.severity, "match");
});

test("a theme with its own --spacing base is left alone: the numbers mean something else there", () => {
  assert.deepEqual(classFindings({ ...BRAND_BLUE, "--spacing": "1px" }, `<i className="p-18" />`, "flag"), []);
});

test("text that only looks like a spacing class is not one", () => {
  const src = `<a href="/p-123" data-id="map-4.5" className="[--m-4.5:1px] scroll-p-4.5">m-2024 p-4.5.1</a>`;
  assert.deepEqual(classFindings(BRAND_BLUE, src, "flag"), []);
});

test("maddox-ignore covers a deliberate in-between class", () => {
  assert.deepEqual(classFindings(BRAND_BLUE, `<i className="p-4.5" /> // maddox-ignore`, "flag"), []);
});

test("a file whose only value is an in-between spacing class does not change the default report's file count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "maddox-step-"));
  try {
    writeFileSync(join(dir, "a.tsx"), `export const a = <i className="p-4.5" />;\n`);
    assert.equal((await audit(dir, truth(BRAND_BLUE))).filesScanned, 0);
    assert.equal((await audit(dir, truth(BRAND_BLUE, "flag"))).filesScanned, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
