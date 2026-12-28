import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyInit, formatInitPlan, planInit } from "../src/init.js";

/** What `npm install -D maddox-engine` leaves in `dir`: the bin link and the package. */
function installIn(dir: string) {
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "maddox-engine", "dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "maddox"), "");
  writeFileSync(join(dir, "node_modules", "maddox-engine", "dist", "cli.js"), "");
}

const CLI_IN = "node_modules/maddox-engine/dist/cli.js";
const hookEntry = (cli: string) => ({ type: "command", command: "node", args: [cli, "hook", "claude-code"] });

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
    // The rule must be as firm as the plain human sentence that worked in testing: no raw values, map a spec's values to the
    // nearest token and say so, never add an ignore comment unless the user asked.
    assert.match(rules, /Do not write raw hex colou?rs/i);
    assert.match(rules, /nearest token/i);
    assert.match(rules, /maddox-ignore/);
    assert.match(rules, /do not add size or spacing tokens/i); // sizes go to the nearest step, new tokens are for colours
    assert.match(rules, /add a named token/i); // no close token: add one properly, do not stop and do not write a raw value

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
    installIn(root);

    const first = planInit({ cwd: root });
    applyInit(first);

    const claude = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
    assert.equal(claude.hooks.PostToolUse.length, 1);
    assert.deepEqual(claude.hooks.PostToolUse[0].hooks[0], hookEntry(join(root, CLI_IN)));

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
    installIn(root);

    const plan = planInit({ cwd: root, claudeSettings: "shared", rules: "skip" });
    applyInit(plan);

    const claude = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
    assert.deepEqual(claude.permissions, { allow: ["Read"] });
    assert.equal(claude.hooks.PostToolUse.length, 2);
    assert.deepEqual(claude.hooks.PostToolUse[1].hooks[0], hookEntry(`\${CLAUDE_PROJECT_DIR}/${CLI_IN}`));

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

// ---- strict checking is on for a new Tailwind v4 project --------------------------------------------------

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

test("init turns strict checking on for a new Tailwind v4 project, and says how to turn it off", () =>
  inTempApp((root) => {
    const plan = planInit({ cwd: root });
    applyInit(plan);
    assert.equal(configOf(root).tailwindDefaults, "flag");
    assert.match(formatInitPlan(plan), /Strict checking is on[^]*"tailwindDefaults": "ignore"/);
  }));

test("--tailwind-defaults ignore is written down, and nothing is said about strict", () =>
  inTempApp((root) => {
    const plan = planInit({ cwd: root, tailwindDefaults: "ignore" });
    applyInit(plan);
    assert.equal(configOf(root).tailwindDefaults, "ignore");
    assert.doesNotMatch(formatInitPlan(plan), /Strict checking/);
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
// ---- git pre-commit hook ----


function makeGitApp(opts: { localBin?: boolean } = {}) {
  const root = makeTempApp();
  execFileSync("git", ["init", "-q"], { cwd: root });
  if (opts.localBin) installIn(root);
  return root;
}
const hookPath = (root: string) => join(root, ".git", "hooks", "pre-commit");
const preCommitAction = (root: string, extra: Record<string, unknown> = {}) =>
  planInit({ cwd: root, ...extra }).actions.find((a) => a.file === ".git/hooks/pre-commit");

test("pre-commit: no git repository means no hook action and no noise", () => {
  const root = makeTempApp();
  try {
    assert.equal(preCommitAction(root), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-commit: a plain repository gets an executable hook that uses the local binary", () => {
  const root = makeGitApp({ localBin: true });
  try {
    const result = planInit({ cwd: root });
    const action = result.actions.find((a) => a.file === ".git/hooks/pre-commit");
    assert.equal(action?.kind, "create");
    assert.equal(action?.executable, true);
    assert.match(action?.content ?? "", /^#!\/bin\/sh\n/);
    assert.match(action?.content ?? "", /\.\/node_modules\/\.bin\/maddox hook pre-commit \|\| exit 1/);
    applyInit(result);
    assert.equal(existsSync(hookPath(root)), true);
    if (process.platform !== "win32") assert.ok((statSync(hookPath(root)).mode & 0o111) !== 0, "hook must be executable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-commit: without a local install it falls back to npx", () => {
  const root = makeGitApp();
  try {
    assert.match(preCommitAction(root)?.content ?? "", /npx -y maddox-engine hook pre-commit \|\| exit 1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-commit: an existing shell hook gets a marked block appended, and a second run changes nothing", () => {
  const root = makeGitApp({ localBin: true });
  try {
    writeFileSync(hookPath(root), "#!/bin/sh\necho linting\n", { mode: 0o755 });
    const first = planInit({ cwd: root });
    const action = first.actions.find((a) => a.file === ".git/hooks/pre-commit");
    assert.equal(action?.kind, "update");
    assert.match(action?.content ?? "", /^#!\/bin\/sh\necho linting\n/);
    assert.match(action?.content ?? "", /maddox pre-commit \(added by maddox init\)/);
    applyInit(first);
    const again = preCommitAction(root);
    assert.equal(again?.kind, "skip");
    assert.match(again?.summary ?? "", /already installed/);
    assert.equal(readFileSync(hookPath(root), "utf8").split("maddox hook pre-commit").length - 1, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-commit: a hook that ends with exec, or is not a shell script, is left alone with the line to add by hand", () => {
  const root = makeGitApp({ localBin: true });
  try {
    writeFileSync(hookPath(root), "#!/bin/sh\nexec lefthook run pre-commit\n", { mode: 0o755 });
    const exec = preCommitAction(root);
    assert.equal(exec?.kind, "skip");
    assert.match(exec?.summary ?? "", /add `\.\/node_modules\/\.bin\/maddox hook pre-commit`/);
    writeFileSync(hookPath(root), "#!/usr/bin/env node\nconsole.log('x')\n", { mode: 0o755 });
    assert.equal(preCommitAction(root)?.kind, "skip");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-commit: core.hooksPath (Husky and similar) is never touched", () => {
  const root = makeGitApp({ localBin: true });
  try {
    execFileSync("git", ["config", "core.hooksPath", ".husky"], { cwd: root });
    const action = preCommitAction(root);
    assert.equal(action?.kind, "skip");
    assert.match(action?.summary ?? "", /core\.hooksPath is set \(\.husky\)/);
    applyInit(planInit({ cwd: root }));
    assert.equal(existsSync(hookPath(root)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-commit: a subfolder of a larger repository and a worktree are skipped, not guessed at", () => {
  const outer = mkdtempSync(join(tmpdir(), "maddox-init-outer-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: outer });
    const inner = join(outer, "apps", "web");
    mkdirSync(join(inner, "src", "app"), { recursive: true });
    writeFileSync(join(inner, "src", "app", "globals.css"), "@theme {\n  --color-brand: #2ee6b8;\n}\n");
    assert.match(preCommitAction(inner)?.summary ?? "", /inside a git repository rooted at/);

    const wt = mkdtempSync(join(tmpdir(), "maddox-init-wt-"));
    mkdirSync(join(wt, "src", "app"), { recursive: true });
    writeFileSync(join(wt, "src", "app", "globals.css"), "@theme {\n  --color-brand: #2ee6b8;\n}\n");
    writeFileSync(join(wt, ".git"), "gitdir: /somewhere/else/.git/worktrees/x\n");
    assert.match(preCommitAction(wt)?.summary ?? "", /worktree or submodule/);
    rmSync(wt, { recursive: true, force: true });
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("pre-commit: --dry-run writes nothing and --no-pre-commit leaves the action out", () => {
  const root = makeGitApp({ localBin: true });
  try {
    applyInit(planInit({ cwd: root, dryRun: true }));
    assert.equal(existsSync(hookPath(root)), false);
    assert.equal(preCommitAction(root, { preCommit: false }), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init never rewrites an existing Maddox block, but a deleted block comes back in the current wording, once", () => {
  const root = makeTempApp();
  try {
    const rules = join(root, "CLAUDE.md");
    const mine = "# My project rules\n- keep it small\n";
    // An earlier release's block is left alone.
    writeFileSync(rules, `${mine}\n<!-- maddox-rules -->\n## Design tokens (Maddox)\n- old wording\n`);
    assert.equal(planInit({ cwd: root }).actions.find((a) => a.file === "CLAUDE.md")?.kind, "skip");
    // Delete the block and run init again: the current wording is added after the project's own lines.
    writeFileSync(rules, mine);
    applyInit(planInit({ cwd: root }));
    const after = readFileSync(rules, "utf8");
    assert.ok(after.startsWith(mine));
    assert.equal(after.split("<!-- maddox-rules -->").length - 1, 1);
    assert.match(after, /Do not write raw hex colou?rs/i);
    assert.doesNotMatch(after, /old wording/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- where the installed copy is: npm workspaces, pnpm, and declared but not installed ----

/** A repository with an app in apps/web that lists maddox-engine, as npm and pnpm workspaces have. */
function withWorkspace(fn: (repo: string, app: string) => void) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "maddox-init-ws-")));
  const app = join(repo, "apps", "web");
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(app, "src", "app"), { recursive: true });
    writeFileSync(join(app, "src", "app", "globals.css"), "@theme {\n  --color-brand: #2ee6b8;\n}\n");
    writeFileSync(join(app, "package.json"), JSON.stringify({ devDependencies: { "maddox-engine": "^0.15.5" } }));
    fn(repo, app);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
const actionFor = (root: string, file: string, extra: Record<string, unknown> = {}) =>
  planInit({ cwd: root, ...extra }).actions.find((a) => a.file === file);
const mcpEntry = (root: string) => JSON.parse(actionFor(root, ".mcp.json")?.content ?? "{}").mcpServers?.maddox;

test("npm workspace: the binary npm put in the repo root is the one init points to", () =>
  withWorkspace((repo, app) => {
    installIn(repo);
    assert.equal(mcpEntry(app).command, "../../node_modules/.bin/maddox");
    assert.ok(existsSync(join(app, mcpEntry(app).command)));
    assert.equal(actionFor(app, ".claude/settings.local.json")?.kind, "create");
    // The line to add by hand is for the hook at the repo root, so its path starts there.
    assert.match(preCommitAction(app)?.summary ?? "", /add `\.\/node_modules\/\.bin\/maddox hook pre-commit`/);
  }));

test("pnpm workspace: the binary stays in the app, and the repo root hook line says so", () =>
  withWorkspace((_repo, app) => {
    installIn(app);
    assert.equal(mcpEntry(app).command, "./node_modules/.bin/maddox");
    assert.match(preCommitAction(app)?.summary ?? "", /add `\.\/apps\/web\/node_modules\/\.bin\/maddox hook pre-commit`/);
  }));

test("a package.json entry with nothing installed is not a local copy, and init says to install first", () =>
  withWorkspace((_repo, app) => {
    const plan = planInit({ cwd: app });
    assert.doesNotMatch(JSON.stringify(plan.actions), /node_modules\/\.bin\/maddox (hook claude-code|mcp)/);
    assert.equal(mcpEntry(app).command, "npx");
    assert.match(actionFor(app, ".claude/settings.local.json")?.summary ?? "", /in package\.json but not installed[^]*`npm install`/);
  }));

test("an install outside the repository is not used", () => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), "maddox-init-out-")));
  try {
    installIn(outer);
    const repo = join(outer, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "globals.css"), "@theme {\n  --color-brand: #2ee6b8;\n}\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    assert.equal(mcpEntry(repo).command, "npx");
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("a pnpm project is told the pnpm command", () =>
  withWorkspace((repo, app) => {
    writeFileSync(join(repo, "pnpm-lock.yaml"), "");
    writeFileSync(join(app, "package.json"), "{}");
    assert.match(actionFor(app, ".claude/settings.local.json")?.summary ?? "", /`pnpm add -D maddox-engine`/);
  }));

// ---- the Claude Code hook must run from any folder ----
// settings.local.json at a repository root also serves sessions started in a subfolder, where ${CLAUDE_PROJECT_DIR} is
// that subfolder, so the local file needs an absolute path. settings.json is only read from the folder it is in.

const LOCAL = ".claude/settings.local.json";
const SHARED = ".claude/settings.json";
const writeHook = (dir: string, file: string, hook: Record<string, unknown>) => {
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, file), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", ...hook }] }] } }));
};
const plannedHook = (root: string, file: string, extra: Record<string, unknown> = {}) =>
  JSON.parse(actionFor(root, file, extra)?.content ?? "{}").hooks?.PostToolUse?.at(-1).hooks[0];

test("claude hook: an npm workspace app points to the repo root's copy, absolute or from the project folder", () =>
  withWorkspace((repo, app) => {
    installIn(repo);
    assert.deepEqual(plannedHook(app, LOCAL), hookEntry(join(repo, CLI_IN)));
    assert.deepEqual(plannedHook(app, SHARED, { claudeSettings: "shared" }), hookEntry(`\${CLAUDE_PROJECT_DIR}/../../${CLI_IN}`));
  }));

test("claude hook: the command written works from a subfolder and from a path with spaces", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "maddox init spaces ")));
  try {
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "src", "globals.css"), "@theme {\n  --color-brand: #2ee6b8;\n}\n");
    installIn(root);
    writeFileSync(join(root, CLI_IN), "console.log(process.argv.slice(2).join(' '))");
    const hook = plannedHook(root, LOCAL);
    const out = execFileSync(hook.command, hook.args, { cwd: join(root, "src", "deep"), encoding: "utf8" });
    assert.equal(out.trim(), "hook claude-code");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claude hook: an entry in any file Claude Code reads for this folder is recognised, so none is added twice", () =>
  withWorkspace((repo, app) => {
    installIn(repo);
    const cli = join(repo, CLI_IN);
    for (const [dir, file] of [[app, SHARED], [app, LOCAL], [repo, LOCAL]]) {
      for (const hook of [{ command: "node", args: [cli, "hook", "claude-code"] }, { command: '"$CLAUDE_PROJECT_DIR"/node_modules/.bin/maddox hook claude-code --insist' }]) {
        writeHook(dir, file, hook);
        const action = actionFor(app, LOCAL);
        assert.equal(action?.kind, "skip", `${file} ${JSON.stringify(hook)}`);
        assert.match(action?.summary ?? "", /already configured/);
        assert.doesNotMatch(action?.summary ?? "", /left unchanged/);
      }
      rmSync(join(dir, ".claude"), { recursive: true });
    }
  }));

test("claude hook: an old relative entry, or one to a copy that is gone, is left alone with what to change", () =>
  withWorkspace((_repo, app) => {
    installIn(app);
    writeHook(app, LOCAL, { command: "./node_modules/.bin/maddox hook claude-code --insist" });
    const old = actionFor(app, LOCAL);
    assert.equal(old?.kind, "skip");
    assert.match(old?.summary ?? "", /fails when Claude Code works in a subfolder/);
    assert.ok(old?.summary.includes(JSON.stringify([join(app, CLI_IN), "hook", "claude-code", "--insist"])));
    writeHook(app, LOCAL, { command: "npx -y maddox-engine hook claude-code" });
    assert.match(actionFor(app, LOCAL)?.summary ?? "", /goes through npx/);
    // An entry in the shared file is never told to use a path that only exists on one machine.
    writeHook(app, SHARED, { command: "./node_modules/.bin/maddox hook claude-code" });
    rmSync(join(app, LOCAL));
    assert.ok(actionFor(app, LOCAL)?.summary.includes(`["\${CLAUDE_PROJECT_DIR}/${CLI_IN}","hook","claude-code"]`));
    rmSync(join(app, SHARED));
    writeHook(app, LOCAL, { command: "node", args: ["/moved/away/node_modules/maddox-engine/dist/cli.js", "hook", "claude-code"] });
    assert.match(actionFor(app, LOCAL)?.summary ?? "", /does not exist/);
  }));
