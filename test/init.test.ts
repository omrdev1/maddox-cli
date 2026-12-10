import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInit, askTailwindDefaults, formatInitPlan, planInit } from "../src/init.js";

function makeTempApp() {
  const root = mkdtempSync(join(tmpdir(), "maddox-init-"));
  mkdirSync(join(root, "src", "app"), { recursive: true });
  writeFileSync(
    join(root, "src", "app", "globals.css"),
    `@theme {\n  --color-brand: #2ee6b8;\n  --spacing-4: 16px;\n}\n`
  );
  return root;
}

test("planInit auto-detects @theme CSS and source dir and respects --dry-run", () => {
  const root = makeTempApp();
  try {
    const dry = planInit({ cwd: root, dryRun: true });
    assert.equal(dry.theme, "src/app/globals.css");
    assert.equal(dry.source, "src");
    assert.equal(dry.actions.length, 4);
    applyInit(dry);
    assert.equal(existsSync(join(root, "maddox.config.json")), false);
    assert.equal(existsSync(join(root, ".mcp.json")), false);
    assert.match(formatInitPlan(dry), /dry run/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyInit skips the Claude hook when maddox-engine is not installed locally, and writes config, .mcp.json, and CLAUDE.md", () => {
  const root = makeTempApp();
  try {
    const first = planInit({ cwd: root });
    applyInit(first);

    const cfg = JSON.parse(readFileSync(join(root, "maddox.config.json"), "utf8"));
    assert.equal(cfg.theme, "src/app/globals.css");
    assert.equal(cfg.source, "src");

    const hookAction = first.actions.find((a) => a.file === ".claude/settings.local.json");
    assert.ok(hookAction);
    assert.equal(hookAction.kind, "skip");
    assert.match(hookAction.summary, /npm install -D maddox-engine/);
    assert.equal(existsSync(join(root, ".claude", "settings.local.json")), false);

    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    assert.deepEqual(mcp.mcpServers.maddox.args, ["-y", "maddox-engine", "mcp"]);

    const rules = readFileSync(join(root, "CLAUDE.md"), "utf8");
    assert.match(rules, /get_design_tokens/);

    // Re-running init must skip all 4 files cleanly
    const second = planInit({ cwd: root });
    assert.ok(second.actions.every((a) => a.kind === "skip"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyInit writes the local Claude hook once maddox-engine is installed locally, without duplicating on re-run", () => {
  const root = makeTempApp();
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { "maddox-engine": "^0.14.1" } }));

    const first = planInit({ cwd: root });
    applyInit(first);

    const claude = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
    assert.equal(claude.hooks.PostToolUse.length, 1);
    assert.equal(claude.hooks.PostToolUse[0].hooks[0].command, "./node_modules/.bin/maddox hook claude-code");

    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.maddox.command, "./node_modules/.bin/maddox");
    assert.deepEqual(mcp.mcpServers.maddox.args, ["mcp"]);

    // Re-running init must skip all 4 files cleanly
    const second = planInit({ cwd: root });
    assert.ok(second.actions.every((a) => a.kind === "skip"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("merges into existing .claude/settings.json and .mcp.json without overwriting other entries", () => {
  const root = makeTempApp();
  try {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Read"] }, hooks: { PostToolUse: [{ matcher: "Bash", hooks: [] }] } })
    );
    writeFileSync(
      join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "other-mcp", args: [] } } })
    );
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { "maddox-engine": "^0.12.0" } }));

    const plan = planInit({ cwd: root, claudeSettings: "shared", rules: "skip" });
    applyInit(plan);

    const claude = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(claude.permissions, { allow: ["Read"] });
    assert.equal(claude.hooks.PostToolUse.length, 2);
    assert.equal(claude.hooks.PostToolUse[1].hooks[0].command, "./node_modules/.bin/maddox hook claude-code");

    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    assert.ok(mcp.mcpServers.other);
    assert.equal(mcp.mcpServers.maddox.command, "./node_modules/.bin/maddox");
    assert.equal(existsSync(join(root, "CLAUDE.md")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("returns theme=null cleanly when no CSS tokens exist", () => {
  const root = mkdtempSync(join(tmpdir(), "maddox-init-empty-"));
  try {
    const plan = planInit({ cwd: root });
    assert.equal(plan.theme, null);
    assert.equal(plan.actions.length, 0);
    assert.match(formatInitPlan(plan), /--theme/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- offering the Tailwind default colour check ----------------------------------------------------------

const configOf = (root: string) => JSON.parse(readFileSync(join(root, "maddox.config.json"), "utf8"));
const inTempApp = (fn: (root: string) => void, css?: string) => {
  const root = makeTempApp();
  if (css !== undefined) writeFileSync(join(root, "src", "app", "globals.css"), css);
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("init writes tailwindDefaults flag into a new config when asked to", () =>
  inTempApp((root) => {
    const plan = planInit({ cwd: root, tailwindDefaults: "flag" });
    applyInit(plan);
    assert.equal(configOf(root).tailwindDefaults, "flag");
    assert.doesNotMatch(formatInitPlan(plan), /Tip:/);
  }));

test("by default init leaves the check off, and says how to turn it on", () =>
  inTempApp((root) => {
    const plan = planInit({ cwd: root });
    applyInit(plan);
    assert.equal("tailwindDefaults" in configOf(root), false);
    assert.match(formatInitPlan(plan), /Tip: .*"tailwindDefaults": "flag"/);
  }));

test("init says nothing about it for a theme without a Tailwind @theme block", () =>
  inTempApp(
    (root) => assert.doesNotMatch(formatInitPlan(planInit({ cwd: root })), /tailwindDefaults/),
    ":root {\n  --color-brand: #2ee6b8;\n}\n"
  ));

test("init says nothing about it when a config already exists, since it will not change it", () =>
  inTempApp((root) => {
    writeFileSync(join(root, "maddox.config.json"), '{"theme":"src/app/globals.css"}\n');
    assert.doesNotMatch(formatInitPlan(planInit({ cwd: root })), /tailwindDefaults/);
  }));

test("the question turns the check on only for an explicit yes", async () => {
  for (const yes of ["y", "Y", " yes "]) assert.equal(await askTailwindDefaults(async () => yes), "flag", yes);
  for (const no of ["", "n", "no", "maybe"]) assert.equal(await askTailwindDefaults(async () => no), undefined, no);
});
