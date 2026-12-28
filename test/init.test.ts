import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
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

const VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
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
    assert.deepEqual(mcp.mcpServers.maddox.args, ["-y", `maddox-engine@${VERSION}`, "mcp", "--prefer-local"]);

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
  const pinned = JSON.stringify(npx(`maddox-engine@${VERSION}`, "--prefer-local"));
  const local = JSON.stringify({ command: "./node_modules/.bin/maddox", args: ["mcp"] });
  const cases: [boolean, Record<string, unknown>, RegExp, string?][] = [
    [false, npx("maddox-engine"), /not pinned/, pinned],
    [false, npx("maddox-engine@latest"), /not pinned/, pinned],
    [false, npx("maddox-engine@0.0.1"), /0\.0\.1, which is older/, pinned],
    [false, npx(`maddox-engine@${VERSION}`), /already configured$/],
    [false, npx("maddox-engine@999.0.0"), /already configured$/],
    [false, { command: "./node_modules/.bin/maddox", args: ["mcp"] }, /does not exist/, pinned],
    [true, npx("maddox-engine"), /through npx/, local],
    [true, npx("maddox-engine@0.0.1", "--prefer-local"), /already configured$/],
    [true, { command: "./node_modules/.bin/maddox", args: ["mcp"] }, /already configured$/],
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
