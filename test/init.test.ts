import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyInit, formatInitPlan, planInit } from "../src/init.js";

/** What `npm install -D maddox-engine` leaves in `dir`: the bin link and the package. */
function installIn(dir: string, version = "1.2.3") {
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "maddox-engine", "dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "maddox"), "");
  writeFileSync(join(dir, "node_modules", "maddox-engine", "dist", "cli.js"), "");
  writeFileSync(join(dir, "node_modules", "maddox-engine", "package.json"), JSON.stringify({ name: "maddox-engine", version }));
}

const CLI_IN = "node_modules/maddox-engine/dist/cli.js";
const hookEntry = (cli: string) => ({ type: "command", command: "node", args: [cli, "hook", "claude-code"] });

const VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
// The same entry for every tool: npx puts the project's own copy on the path from any folder in it, whatever its version,
// and only when there is none does the pinned version run.
const MCP_ENTRY = { command: "npx", args: ["-c", `maddox mcp || npx --call= -y maddox-engine@${VERSION} mcp`] };
const LOCAL_LINE = "./node_modules/.bin/maddox hook pre-commit || exit 1";
const pinnedLine = (version: string) =>
  `if [ -x ./node_modules/.bin/maddox ]; then ./node_modules/.bin/maddox hook pre-commit; else npx -y maddox-engine@${version} hook pre-commit; fi || exit 1`;
const blockOf = (line: string) => `# >>> maddox pre-commit (added by maddox init) >>>\n${line}\n# <<< maddox pre-commit <<<`;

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
    assert.deepEqual(mcp.mcpServers.maddox, MCP_ENTRY);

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
    assert.deepEqual(mcp.mcpServers.maddox, MCP_ENTRY);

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
    assert.deepEqual(mcp.mcpServers.maddox, MCP_ENTRY);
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

test("pre-commit: without a local install it uses npx, pinned to the running version", () => {
  const root = makeGitApp();
  try {
    assert.equal(preCommitAction(root)?.content, `#!/bin/sh\n${blockOf(pinnedLine(VERSION))}\n`);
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

test("npm workspace: the binary npm put in the repo root is the one init points to", () =>
  withWorkspace((repo, app) => {
    installIn(repo);
    assert.equal(actionFor(app, ".claude/settings.local.json")?.kind, "create");
    // The line to add by hand is for the hook at the repo root, so its path starts there.
    assert.match(preCommitAction(app)?.summary ?? "", /add `\.\/node_modules\/\.bin\/maddox hook pre-commit`/);
  }));

test("pnpm workspace: the binary stays in the app, and the repo root hook line says so", () =>
  withWorkspace((_repo, app) => {
    installIn(app);
    assert.match(preCommitAction(app)?.summary ?? "", /add `\.\/apps\/web\/node_modules\/\.bin\/maddox hook pre-commit`/);
  }));

test("a package.json entry with nothing installed is not a local copy, and init says to install first", () =>
  withWorkspace((_repo, app) => {
    const plan = planInit({ cwd: app });
    assert.doesNotMatch(JSON.stringify(plan.actions), /node_modules\/\.bin\/maddox (hook claude-code|mcp)/);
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
    assert.match(planInit({ cwd: repo }).installFirst ?? "", /not installed/);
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
    assert.match(old?.summary ?? "", /fails when the tool is started in a subfolder/);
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

// ---- pinned npx commands, for projects without an installed copy ----

const withGitApp = (localBin: boolean, fn: (root: string) => void) => {
  const root = makeGitApp({ localBin });
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const OLD_LINE = "npx -y maddox-engine hook pre-commit || exit 1";

test("pre-commit: an old Maddox block is refreshed, and every byte around it is kept", () => {
  const before = "#!/bin/sh\n# mine\necho before  \n\n";
  const after = "\n\necho after\t\n# no newline at the end";
  for (const [localBin, old, fresh] of [
    [false, OLD_LINE, pinnedLine(VERSION)], // written by 0.15.5 and earlier
    [false, pinnedLine("0.0.1"), pinnedLine(VERSION)],
    [false, LOCAL_LINE, pinnedLine(VERSION)], // the installed copy is gone
    [true, OLD_LINE, LOCAL_LINE], // installed since
    [true, pinnedLine("0.0.1"), LOCAL_LINE],
  ] as const) {
    withGitApp(localBin, (root) => {
      writeFileSync(hookPath(root), before + blockOf(old) + after, { mode: 0o700 });
      const plan = planInit({ cwd: root });
      const action = plan.actions.find((a) => a.file === ".git/hooks/pre-commit");
      assert.equal(action?.kind, "update", old);
      applyInit(plan);
      assert.equal(readFileSync(hookPath(root), "utf8"), before + blockOf(fresh) + after);
      if (process.platform !== "win32") assert.equal(statSync(hookPath(root)).mode & 0o777, 0o700, "the hook's own permissions are kept");
      assert.equal(preCommitAction(root)?.kind, "skip"); // and a second run changes nothing
    });
  }
});

test("pre-commit: --dry-run shows the old and new line of a refresh and writes nothing", () =>
  withGitApp(false, (root) => {
    const text = `#!/bin/sh\n${blockOf(pinnedLine("0.0.1"))}\n`;
    writeFileSync(hookPath(root), text);
    const plan = planInit({ cwd: root, dryRun: true });
    const shown = formatInitPlan(plan);
    assert.ok(shown.includes("[update] .git/hooks/pre-commit"));
    assert.ok(shown.includes(pinnedLine("0.0.1")) && shown.includes(pinnedLine(VERSION)));
    applyInit(plan);
    assert.equal(readFileSync(hookPath(root), "utf8"), text);
  }));

test("pre-commit: a block that was edited, is newer, or has lost its end marker is not rewritten", () =>
  withGitApp(false, (root) => {
    const cases: [string, RegExp][] = [
      [blockOf("npx -y maddox-engine@0.0.1 hook pre-commit --all || exit 1"), /edited[^]*maddox-engine@/],
      [blockOf(pinnedLine("999.0.0")), /999\.0\.0[^]*newer/],
      [`# >>> maddox pre-commit (added by maddox init) >>>\n${OLD_LINE}\necho mine\n`, /edited/],
    ];
    for (const [text, message] of cases) {
      writeFileSync(hookPath(root), `#!/bin/sh\n${text}\n`);
      const action = preCommitAction(root);
      assert.equal(action?.kind, "skip", text);
      assert.match(action?.summary ?? "", message);
    }
  }));

test("pre-commit: a hand-added maddox line, pinned or not, is recognised and never doubled", () =>
  withGitApp(false, (root) => {
    const cases: [string, RegExp][] = [
      ["npx maddox-engine hook pre-commit", /not pinned/],
      ["npx -y maddox-engine@latest hook pre-commit", /not pinned/],
      ["npx -y maddox-engine@0.0.1 hook pre-commit", /0\.0\.1, which is older/],
      ['npx -y "maddox-engine@0.0.1" hook pre-commit', /0\.0\.1, which is older/],
      ["pnpm dlx maddox-engine@0.0.1 hook pre-commit", /0\.0\.1, which is older/],
      [`npx -y maddox-engine@${VERSION} hook pre-commit`, /already installed$/],
      ["./node_modules/.bin/maddox hook pre-commit", /already installed$/],
    ];
    for (const [line, message] of cases) {
      writeFileSync(hookPath(root), `#!/bin/sh\n${line}\n`);
      const action = preCommitAction(root);
      assert.equal(action?.kind, "skip", line);
      assert.match(action?.summary ?? "", message, line);
    }
  }));

test("pre-commit: the hook runs an installed copy when there is one, passes on its result, and only then falls back to npx", { skip: process.platform === "win32" }, () =>
  withGitApp(false, (root) => {
    applyInit(planInit({ cwd: root }));
    const bin = join(root, "fake-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 });
    const runHook = () => spawnSync("sh", [hookPath(root)], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(runHook().stdout.trim(), `npx -y maddox-engine@${VERSION} hook pre-commit`);
    // Installed after init ran: used straight away, and a failing check still blocks the commit.
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "maddox"), '#!/bin/sh\necho "local $*"\nexit 1\n', { mode: 0o755 });
    const local = runHook();
    assert.equal(local.stdout.trim(), "local hook pre-commit");
    assert.equal(local.status, 1);
  }));

test(".mcp.json: an existing entry is never changed, and init says what to change when it needs it", () => {
  const npx = (spec: string, ...rest: string[]) => ({ command: "npx", args: ["-y", spec, "mcp", ...rest] });
  const ours = (version: string) => ({ command: "npx", args: ["-c", `maddox mcp || npx --call= -y maddox-engine@${version} mcp`] });
  const wantedText = JSON.stringify(MCP_ENTRY);
  // The installed copy in these cases is 1.2.3.
  const cases: [boolean, Record<string, unknown>, RegExp, string?][] = [
    [false, npx("maddox-engine"), /not pinned/, wantedText],
    [false, npx("maddox-engine@latest"), /not pinned/, wantedText],
    [false, npx("maddox-engine@0.0.1"), /0\.0\.1, which is older/, wantedText],
    [false, npx(`maddox-engine@${VERSION}`), /already configured$/],
    [false, npx("maddox-engine@999.0.0"), /already configured$/],
    [false, ours(VERSION), /already configured$/],
    [false, ours("0.0.1"), /0\.0\.1, which is older/, wantedText],
    [false, { command: "./node_modules/.bin/maddox", args: ["mcp"] }, /started in a subfolder/, wantedText],
    [false, { command: "/gone/node_modules/.bin/maddox", args: ["mcp"] }, /does not exist/, wantedText],
    [true, npx("maddox-engine"), /not pinned/, wantedText],
    [true, npx("maddox-engine@0.0.1"), /0\.0\.1, but 1\.2\.3 is installed/, wantedText],
    [true, npx("maddox-engine@999.0.0"), /999\.0\.0, but 1\.2\.3 is installed/, wantedText],
    [true, npx("maddox-engine@1.2.3"), /already configured$/],
    [true, ours("0.0.1"), /already configured$/], // the installed copy runs, so the version in the fallback does not matter
    [true, { command: "./node_modules/.bin/maddox", args: ["mcp"] }, /started in a subfolder/, wantedText],
    [true, { command: "my-wrapper" }, /already configured$/],
  ];
  for (const [localBin, entry, message, wanted] of cases) {
    withGitApp(localBin, (root) => {
      const text = JSON.stringify({ mcpServers: { maddox: entry } });
      writeFileSync(join(root, ".mcp.json"), text);
      const plan = planInit({ cwd: root });
      const action = plan.actions.find((a) => a.file === ".mcp.json");
      assert.equal(action?.kind, "skip");
      assert.match(action?.summary ?? "", message, JSON.stringify(entry));
      if (wanted) assert.ok(action?.summary.includes(wanted), action?.summary);
      applyInit(plan);
      assert.equal(readFileSync(join(root, ".mcp.json"), "utf8"), text);
    });
  }
});

test("without an installed copy, init recommends installing one first; with one, it does not", () => {
  withGitApp(false, (root) => {
    assert.match(formatInitPlan(planInit({ cwd: root })), /^Maddox init:\n {2}Recommended first: [^]*`npm install -D maddox-engine`/);
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    assert.match(formatInitPlan(planInit({ cwd: root })), /Recommended first: [^]*`pnpm add -D maddox-engine`/);
  });
  withGitApp(true, (root) => assert.doesNotMatch(formatInitPlan(planInit({ cwd: root })), /Recommended first/));
});

// ---- tools that do not read .mcp.json ----

const TOOL_FILES = {
  cursor: ".cursor/mcp.json",
  codex: ".codex/config.toml",
  windsurf: ".devin/mcp_config.json",
  antigravity: ".agents/mcp_config.json",
} as const;
const CODEX_TABLE = `[mcp_servers.maddox]\ncommand = "npx"\nargs = ["-c", "maddox mcp || npx --call= -y maddox-engine@${VERSION} mcp"]\n`;
const put = (root: string, file: string, text: string) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const written = (root: string, options: Record<string, unknown> = {}) =>
  planInit({ cwd: root, ...options }).actions.filter((a) => a.kind !== "skip").map((a) => a.file);

test("tools: a project that uses none of them gets none of their files", () =>
  inTempApp((root) => {
    put(root, ".agents/skills/x/SKILL.md", "shared by many tools, so not a sign of Antigravity");
    const files = written(root);
    for (const file of Object.values(TOOL_FILES)) assert.ok(!files.includes(file), file);
  }));

test("tools: each is written when the project uses that tool, and only that one", () => {
  const signs: [keyof typeof TOOL_FILES, string][] = [
    ["cursor", ".cursor/rules/a.mdc"], ["cursor", ".cursorrules"],
    ["codex", ".codex/config.toml"],
    ["windsurf", ".windsurf/rules/a.md"], ["windsurf", ".windsurfrules"], ["windsurf", ".devin/rules/a.md"],
    ["antigravity", ".agents/rules/a.md"], ["antigravity", ".agent/rules/a.md"],
  ];
  for (const [tool, sign] of signs) {
    inTempApp((root) => {
      put(root, sign, "");
      const files = written(root).filter((f) => (Object.values(TOOL_FILES) as string[]).includes(f));
      assert.deepEqual(files, [TOOL_FILES[tool]], sign);
    });
  }
});

test("tools: --tools writes the right format for each, once; --dry-run and --no-mcp write none", () =>
  inTempApp((root) => {
    const tools = Object.keys(TOOL_FILES);
    applyInit(planInit({ cwd: root, tools, dryRun: true } as never));
    assert.ok(Object.values(TOOL_FILES).every((f) => !existsSync(join(root, f))));
    assert.ok(formatInitPlan(planInit({ cwd: root, tools, dryRun: true } as never)).includes("[create] .codex/config.toml"));
    assert.ok(!written(root, { tools, mcp: false }).some((f) => (Object.values(TOOL_FILES) as string[]).includes(f)));
    applyInit(planInit({ cwd: root, tools } as never));
    for (const file of [".mcp.json", TOOL_FILES.cursor, TOOL_FILES.windsurf, TOOL_FILES.antigravity]) {
      assert.deepEqual(JSON.parse(readFileSync(join(root, file), "utf8")), { mcpServers: { maddox: MCP_ENTRY } }, file);
    }
    assert.equal(readFileSync(join(root, TOOL_FILES.codex), "utf8"), CODEX_TABLE);
    assert.deepEqual(written(root, { tools }), []); // a second run changes nothing
  }));

test("tools: other servers are kept, and a file init cannot read safely is left alone with the text to add", () =>
  inTempApp((root) => {
    put(root, TOOL_FILES.cursor, '{"mcpServers":{"other":{"url":"https://example.com/mcp"}},"x":1}');
    put(root, TOOL_FILES.antigravity, '{\n  // my comment\n  "mcpServers": {}\n}\n');
    const plan = planInit({ cwd: root });
    const cursor = JSON.parse(plan.actions.find((a) => a.file === TOOL_FILES.cursor)?.content ?? "{}");
    assert.deepEqual(cursor, { mcpServers: { other: { url: "https://example.com/mcp" }, maddox: MCP_ENTRY }, x: 1 });
    const commented = plan.actions.find((a) => a.file === TOOL_FILES.antigravity);
    assert.equal(commented?.kind, "skip");
    assert.ok(commented?.summary.includes(JSON.stringify({ maddox: MCP_ENTRY })), commented?.summary);
  }));

test("codex: the table is added after the file's own text, comments included, byte for byte", () => {
  for (const before of [
    '# my settings\nmodel = "x" # why\n\n[mcp_servers.other]\ncommand = "a"\n',
    'model = "x"', // no newline at the end
    '[mcp_servers]\nother = { command = "a" }\n',
  ]) {
    inTempApp((root) => {
      put(root, TOOL_FILES.codex, before);
      const content = planInit({ cwd: root }).actions.find((a) => a.file === TOOL_FILES.codex)?.content ?? "";
      assert.equal(content, `${before}${before.endsWith("\n") ? "" : "\n"}\n${CODEX_TABLE}`);
    });
  }
});

test("codex: an existing entry is never doubled, since a second one would make the whole file invalid", () => {
  const cases: [string, RegExp][] = [
    [CODEX_TABLE, /already configured$/],
    ['[mcp_servers.maddox]\ncommand = "npx"\nargs = ["-y", "maddox-engine", "mcp"]\n\n[tools]\nx = 1\n', /not pinned[^]*maddox-engine@/],
    ['[mcp_servers."maddox"]\ncommand = "npx"\nargs = [\n  "-y",\n  "maddox-engine@0.0.1",\n  "mcp",\n]\n', /0\.0\.1, which is older/],
    ['[mcp_servers.maddox]\ncommand = "./node_modules/.bin/maddox"\nargs = ["mcp"]\n', /started in a subfolder/],
    ['mcp_servers.maddox.command = "npx"\n', /left unchanged/],
    ['[mcp_servers]\nmaddox = { command = "npx" }\n', /left unchanged/],
    ['mcp_servers = { other = { command = "a" } }\n', /left unchanged/],
    ['# [mcp_servers.maddox] is switched off\n', /left unchanged/],
  ];
  for (const [text, message] of cases) {
    inTempApp((root) => {
      put(root, TOOL_FILES.codex, text);
      const action = planInit({ cwd: root }).actions.find((a) => a.file === TOOL_FILES.codex);
      assert.equal(action?.kind, "skip", text);
      assert.match(action?.summary ?? "", message, text);
    });
  }
});

// ---- rules go to a file each tool reads ----

const ruleFiles = (root: string, options: Record<string, unknown> = {}) =>
  planInit({ cwd: root, ...options }).actions.map((a) => a.file).filter((f) => /^(CLAUDE|AGENTS)\.md$|\.mdc$/.test(f));

test("rules: AGENTS.md is used when a tool that does not read CLAUDE.md is in use", () => {
  inTempApp((root) => assert.deepEqual(ruleFiles(root), ["CLAUDE.md"]));
  inTempApp((root) => assert.deepEqual(ruleFiles(root, { tools: ["codex"] }), ["AGENTS.md"])); // Claude Code reads it too
  inTempApp((root) => {
    put(root, "CLAUDE.md", "# mine\n");
    assert.deepEqual(ruleFiles(root), ["CLAUDE.md"]);
    for (const tool of ["cursor", "codex", "antigravity"]) assert.deepEqual(ruleFiles(root, { tools: [tool] }), ["CLAUDE.md", "AGENTS.md"], tool);
    assert.deepEqual(ruleFiles(root, { tools: ["windsurf"] }), ["CLAUDE.md"]);
    assert.deepEqual(ruleFiles(root, { tools: ["codex"], rules: "claude" }), ["CLAUDE.md"]); // an explicit choice wins
    put(root, "CLAUDE.md", "@AGENTS.md\n");
    assert.deepEqual(ruleFiles(root, { tools: ["codex"] }), ["AGENTS.md"]);
  });
  // Claude Code skips AGENTS.md when there is a CLAUDE.md anywhere above it.
  withWorkspace((repo, app) => {
    put(repo, "CLAUDE.md", "# repo\n");
    assert.deepEqual(ruleFiles(app, { tools: ["codex"] }), ["CLAUDE.md", "AGENTS.md"]);
  });
});

test("rules: the Cursor rule file is always applied, and an old one that never was is pointed out", () =>
  inTempApp((root) => {
    put(root, ".cursor/rules/mine.mdc", "");
    assert.deepEqual(ruleFiles(root), [".cursor/rules/maddox.mdc"]);
    applyInit(planInit({ cwd: root }));
    assert.match(readFileSync(join(root, ".cursor/rules/maddox.mdc"), "utf8"), /^---\nalwaysApply: true\n---\n\n<!-- maddox-rules -->/);
    const old = "<!-- maddox-rules -->\n## Design tokens (Maddox)\n";
    put(root, ".cursor/rules/maddox.mdc", old);
    const action = actionFor(root, ".cursor/rules/maddox.mdc");
    assert.equal(action?.kind, "skip");
    assert.match(action?.summary ?? "", /alwaysApply: true/);
  }));

// ---- the MCP entry itself, run the way a tool runs it ----

/** Runs the entry from `cwd` with no network, and with the inner npx replaced by one that prints what it was asked for. */
function runEntry(root: string, cwd: string) {
  const bin = join(root, "fake-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "download $*"\n', { mode: 0o755 });
  const realNpx = execFileSync("sh", ["-c", "command -v npx"], { encoding: "utf8" }).trim();
  // `npm test` and npx pass their own settings on, including which project they run in.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith("npm_")));
  const env = { ...clean, PATH: `${bin}:${process.env.PATH}`, npm_config_registry: "http://127.0.0.1:9", npm_config_cache: join(root, "empty-cache"), npm_config_update_notifier: "false" };
  return spawnSync(realNpx, MCP_ENTRY.args, { cwd, env, encoding: "utf8" }).stdout.trim();
}

test("the MCP entry runs an installed copy of any version, offline, from a subfolder of an npm or pnpm workspace app", { skip: process.platform === "win32" }, () => {
  for (const where of ["npm", "pnpm"]) {
    withWorkspace((repo, app) => {
      writeFileSync(join(repo, "package.json"), JSON.stringify({ private: true, workspaces: ["apps/*"] }));
      const home = where === "npm" ? repo : app;
      installIn(home, "0.0.1");
      writeFileSync(join(home, "node_modules", ".bin", "maddox"), '#!/bin/sh\necho "installed $*"\n');
      chmodSync(join(home, "node_modules", ".bin", "maddox"), 0o755);
      assert.equal(runEntry(repo, app), "installed mcp", where);
      assert.equal(runEntry(repo, join(app, "src", "app")), "installed mcp", `${where} subfolder`);
    });
  }
});

test("the MCP entry asks for the pinned version only when nothing is installed", { skip: process.platform === "win32" }, () =>
  withWorkspace((repo, app) => assert.equal(runEntry(repo, app), `download --call= -y maddox-engine@${VERSION} mcp`)));

// ---- files that are reached through a link out of the project ----

test("a settings folder linked outside the project is skipped with the text to add, and init finishes the rest", { skip: process.platform === "win32" }, () => {
  const tools = Object.keys(TOOL_FILES) as (keyof typeof TOOL_FILES)[];
  for (const target of ["outside", "missing"] as const) {
    withGitApp(false, (root) => {
      const outside = mkdtempSync(join(tmpdir(), "maddox-init-linked-"));
      try {
        for (const tool of tools) symlinkSync(target === "outside" ? outside : join(outside, "missing"), join(root, dirname(TOOL_FILES[tool])));
        const dry = planInit({ cwd: root, tools, dryRun: true });
        const plan = planInit({ cwd: root, tools });
        assert.deepEqual(dry.actions, plan.actions); // --dry-run shows exactly what will happen
        for (const tool of tools) {
          const action = plan.actions.find((a) => a.file === TOOL_FILES[tool]);
          assert.equal(action?.kind, "skip", tool);
          assert.match(action?.summary ?? "", /link/, tool);
          assert.ok(action?.summary.includes(`npx --call= -y maddox-engine@${VERSION} mcp`), tool);
        }
        applyInit(plan);
        for (const file of ["maddox.config.json", ".mcp.json", "AGENTS.md", ".git/hooks/pre-commit"]) assert.ok(existsSync(join(root, file)), file);
        assert.deepEqual(readdirSync(outside), []);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  }
});

test("a linked rules file or a plain file in the way is skipped too, and a link inside the project still works", { skip: process.platform === "win32" }, () =>
  inTempApp((root) => {
    const outside = mkdtempSync(join(tmpdir(), "maddox-init-linked-"));
    try {
      writeFileSync(join(outside, "shared.md"), "# shared by many projects\n");
      symlinkSync(join(outside, "shared.md"), join(root, "CLAUDE.md"));
      put(root, ".codex", "a file, not a folder");
      mkdirSync(join(root, "settings"));
      symlinkSync(join(root, "settings"), join(root, ".cursor"));
      const plan = planInit({ cwd: root });
      const rules = plan.actions.find((a) => a.file === "CLAUDE.md");
      assert.equal(rules?.kind, "skip");
      assert.match(rules?.summary ?? "", /Do not write raw hex/);
      assert.equal(plan.actions.find((a) => a.file === TOOL_FILES.codex)?.kind, "skip");
      applyInit(plan);
      assert.equal(readFileSync(join(outside, "shared.md"), "utf8"), "# shared by many projects\n");
      assert.ok(existsSync(join(root, "settings", "mcp.json")));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }));
