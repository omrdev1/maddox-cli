// The parts of the Tailwind default colour feature that live in the CLI package: output wording, the
// markdown note, the config key and the real entry point. The engine-level tests are in
// tailwindDefaults.test.ts, which maddox-engine shares.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../src/config.js";
import { nearestNote, toMarkdown, summarize } from "../src/format.js";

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

test("the markdown report labels a Tailwind default in the unrecognized table", () => {
  const md = toMarkdown(
    summarize([{ file: "a.tsx", line: 1, kind: "color", rawValue: "text-white", severity: "unrecognized", origin: "tailwind-default" }], 1)
  );
  assert.match(md, /`text-white` \| unrecognized \(Tailwind default\) \|/);
});

test("config accepts tailwindDefaults flag or ignore and rejects anything else", () => {
  withConfig({ theme: "theme.css", tailwindDefaults: "flag" }, (p) => assert.equal(loadConfig(p).tailwindDefaults, "flag"));
  withConfig({ theme: "theme.css", tailwindDefaults: "ignore" }, (p) => assert.equal(loadConfig(p).tailwindDefaults, "ignore"));
  withConfig({ theme: "theme.css" }, (p) => assert.equal(loadConfig(p).tailwindDefaults, undefined));
  withConfig({ theme: "theme.css", tailwindDefaults: "yes" }, (p) => assert.throws(() => loadConfig(p), /tailwindDefaults/));
});


// ---- end to end through the real entry point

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

