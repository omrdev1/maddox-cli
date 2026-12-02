// Tailwind's default palette (`bg-red-500`) is only "on system" if your theme defines it. These tests cover
// extraction of palette classes, the ignore/flag modes, suggestions and the advisory count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractFromContent } from "../src/extract.js";
import { diffUsages, countIgnoredTailwindDefaults } from "../src/diff.js";
import { attachSuggestions } from "../src/suggestFix.js";
import { audit } from "../src/core.js";
import { loadConfig } from "../src/config.js";
import { nearestNote, toMarkdown, summarize } from "../src/format.js";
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

test("the text note names a Tailwind default when there is no near token", () => {
  assert.equal(
    nearestNote({ severity: "unrecognized", origin: "tailwind-default" }),
    " (Tailwind default colour, not in your theme)"
  );
  assert.equal(nearestNote({ severity: "near-miss", nearestToken: "--color-danger", origin: "tailwind-default" }), " (nearest: --color-danger)");
});

test("the markdown report mentions ignored Tailwind defaults only when there are some", () => {
  const summary = summarize([], 3);
  assert.doesNotMatch(toMarkdown(summary), /Tailwind/);
  assert.match(toMarkdown(summary, { tailwindDefaultsIgnored: 4 }), /4 Tailwind default colour uses? not in your theme.*tailwindDefaults/s);
});

function withConfig(body: unknown, fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "maddox-cfg-"));
  writeFileSync(join(dir, "theme.css"), "@theme { --color-brand: #2563eb; }");
  writeFileSync(join(dir, "maddox.config.json"), JSON.stringify(body));
  try {
    fn(join(dir, "maddox.config.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("config accepts tailwindDefaults flag or ignore and rejects anything else", () => {
  withConfig({ theme: "theme.css", tailwindDefaults: "flag" }, (p) => assert.equal(loadConfig(p).tailwindDefaults, "flag"));
  withConfig({ theme: "theme.css", tailwindDefaults: "ignore" }, (p) => assert.equal(loadConfig(p).tailwindDefaults, "ignore"));
  withConfig({ theme: "theme.css" }, (p) => assert.equal(loadConfig(p).tailwindDefaults, undefined));
  withConfig({ theme: "theme.css", tailwindDefaults: "yes" }, (p) => assert.throws(() => loadConfig(p), /tailwindDefaults/));
});

// ---- end to end through the real entry point -------------------------------------------------------------

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const CLI = resolve("src/cli.ts");
function cli(cwd: string, args: string[]) {
  const env = { ...process.env };
  delete env.MADDOX_API_KEY;
  delete env.GITHUB_ACTIONS;
  const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), CLI, ...args], { cwd, env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function withApp(config: unknown, fn: (dir: string) => void) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "maddox-tw-e2e-")));
  mkdirSync(join(dir, ".git"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "theme.css"), "@theme {\n  --color-brand: #2563eb;\n  --color-ink: #111111;\n}\n");
  writeFileSync(join(dir, "src", "Card.tsx"), `export const C = () => <div className="bg-red-500 text-ink" />;\n`);
  if (config !== null) writeFileSync(join(dir, "maddox.config.json"), JSON.stringify(config));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI default: stdout has no palette finding, and a note goes to stderr", () =>
  withApp(null, (dir) => {
    const r = cli(dir, ["src", "theme.css", "--format", "json"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(r.out).findings, []);
    assert.match(r.err, /1 Tailwind default colour use not in your theme was not counted/);
  }));

test("CLI --tailwind-defaults flag reports the palette class", () =>
  withApp(null, (dir) => {
    const r = cli(dir, ["src", "theme.css", "--tailwind-defaults", "flag", "--format", "json"]);
    const findings = JSON.parse(r.out).findings as { rawValue: string; origin?: string; severity: string }[];
    assert.deepEqual(findings.filter((f) => f.severity !== "match").map((f) => [f.rawValue, f.origin]), [["bg-red-500", "tailwind-default"]]);
    assert.equal(r.err.includes("not counted"), false);
  }));

test("CLI reads tailwindDefaults from maddox.config.json, and the flag overrides it", () =>
  withApp({ theme: "theme.css", source: "src", tailwindDefaults: "flag" }, (dir) => {
    const fromConfig = JSON.parse(cli(dir, ["--format", "json"]).out).findings as { origin?: string }[];
    assert.ok(fromConfig.some((f) => f.origin === "tailwind-default"));
    const overridden = JSON.parse(cli(dir, ["--tailwind-defaults", "ignore", "--format", "json"]).out).findings as { origin?: string }[];
    assert.ok(!overridden.some((f) => f.origin === "tailwind-default"));
  }));

test("CLI rejects an invalid --tailwind-defaults value with the scan-error exit code", () =>
  withApp(null, (dir) => {
    const r = cli(dir, ["src", "theme.css", "--tailwind-defaults", "maybe"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /Use: ignore or flag/);
  }));

test("maddox check honours tailwindDefaults from the config", () =>
  withApp({ theme: "theme.css", source: "src", tailwindDefaults: "flag" }, (dir) => {
    const r = cli(dir, ["check", "src/Card.tsx", "--format", "json"]);
    const out = JSON.parse(r.out) as { findings: { rawValue: string; origin?: string }[] };
    assert.deepEqual(out.findings.map((f) => [f.rawValue, f.origin]), [["bg-red-500", "tailwind-default"]]);
  }));

test("maddox check without the setting reports nothing for a palette class", () =>
  withApp({ theme: "theme.css", source: "src" }, (dir) => {
    const r = cli(dir, ["check", "src/Card.tsx", "--format", "json"]);
    assert.deepEqual((JSON.parse(r.out) as { findings: unknown[] }).findings, []);
    assert.equal(r.code, 0);
  }));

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
