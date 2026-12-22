// An agent that is told to use a designer's raw values can silence Maddox with a `maddox-ignore` comment, and Maddox
// then truthfully reports "no drift". With `"ignoreComments": "flag"` a newly added directive is reported, together with
// what it hides, so the suppression is visible to the agent and to the person reading the session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeHook } from "../src/hook.js";
import { loadConfig } from "../src/config.js";

const THEME = "@theme {\n  --color-ink: #111111;\n  --color-paper: #fafafa;\n}\n";
const CLEAN = 'export const card = "bg-paper text-ink";\n';
const SUPPRESSED = '// maddox-ignore-next-line\nexport const card = "bg-[#123456] text-ink";\n';

function project(settings: Record<string, unknown>, committed: string, fn: (dir: string, stateDir: string) => void) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "maddox-ignore-test-")));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" } });
  git(["init", "-q"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "maddox.config.json"), JSON.stringify({ theme: "theme.css", source: "src", ...settings }));
  writeFileSync(join(dir, "theme.css"), THEME);
  writeFileSync(join(dir, "src/card.tsx"), committed);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
  try { fn(dir, join(dir, ".hook-state")); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const write = (dir: string, content: string, stateDir: string, insist = false) => {
  writeFileSync(join(dir, "src/card.tsx"), content);
  return claudeCodeHook(
    JSON.stringify({ cwd: dir, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(dir, "src/card.tsx") } }),
    { stateDir, insist }
  ) as { hookSpecificOutput?: { additionalContext: string }; decision?: string; reason?: string } | null;
};

test("flag mode: a newly added maddox-ignore is reported with the value it hides", () =>
  project({ ignoreComments: "flag" }, CLEAN, (dir, stateDir) => {
    const out = write(dir, SUPPRESSED, stateDir);
    assert.ok(out, "the suppression must not be silent");
    const msg = out.hookSpecificOutput!.additionalContext;
    assert.match(msg, /added 1 maddox-ignore comment/);
    assert.match(msg, /#123456/);
    assert.match(msg, /exceptions the user has asked for/);
  }));

test("default mode is unchanged: the same suppression stays silent", () =>
  project({}, CLEAN, (dir, stateDir) => {
    assert.equal(write(dir, SUPPRESSED, stateDir), null);
  }));

test("flag mode: an ignore that was already committed is not reported again", () =>
  project({ ignoreComments: "flag" }, SUPPRESSED, (dir, stateDir) => {
    assert.equal(write(dir, SUPPRESSED + "// a harmless later edit\n", stateDir), null);
  }));

test("flag mode with --insist blocks until the agent deals with the suppression", () =>
  project({ ignoreComments: "flag" }, CLEAN, (dir, stateDir) => {
    const out = write(dir, SUPPRESSED, stateDir, true);
    assert.equal(out?.decision, "block");
    assert.match(out?.reason ?? "", /maddox-ignore/);
  }));

test("flag mode: clean edits with no ignore comments stay quiet", () =>
  project({ ignoreComments: "flag" }, CLEAN, (dir, stateDir) => {
    assert.equal(write(dir, 'export const card = "bg-ink text-paper";\n', stateDir), null);
  }));

test("ignoreComments must be allow or flag", () =>
  project({ ignoreComments: "sometimes" }, CLEAN, (dir) => {
    assert.throws(() => loadConfig(join(dir, "maddox.config.json")), /ignoreComments/);
  }));
