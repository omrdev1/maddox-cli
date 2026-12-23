// New size tokens that only copy a raw value (`--spacing-inv-11: 11px`): the check would come back clean while the
// design system gained a step nobody asked for. In `tailwindDefaults: "flag"` mode Maddox says so.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { claudeCodeHook } from "../src/hook.js";
import { createMaddoxMcpServer } from "../src/mcp.js";
import { copiedSizeTokens } from "../src/diff.js";

const INK = { "--color-ink": "#111111" };
const names = (before: Record<string, string>, added: Record<string, string>) =>
  copiedSizeTokens(before, { ...before, ...added }).map((t) => [t.name, t.nearest]);

test("a new size or spacing token within 2px of an existing step is a copy", () => {
  assert.deepEqual(names(INK, { "--spacing-inv-11": "11px", "--text-caption": "0.6875rem" }), [
    ["--spacing-inv-11", "--spacing-2.5"],
    ["--text-caption", "--text-xs"],
  ]);
});

test("a real new step, a colour, a radius and a line height are not copies", () => {
  assert.deepEqual(names(INK, {
    "--text-hero": "84px", "--spacing-gutter": "72px", "--status-late": "#96610c", "--radius-panel": "12px", "--text-sm--line-height": "1.25rem",
  }), []);
});

test("redefining a step the scale already has is not a copy, and neither is a token that was there before", () => {
  assert.deepEqual(names(INK, { "--text-sm": "13px" }), []);
  assert.deepEqual(names({ ...INK, "--spacing-inv-11": "11px" }, {}), []);
});

test("a theme with its own steps is compared with those", () => {
  assert.deepEqual(names({ ...INK, "--spacing-md": "30px" }, { "--spacing-card": "11px" }), []);
  assert.deepEqual(names({ ...INK, "--spacing-md": "30px" }, { "--spacing-card": "31px" }), [["--spacing-card", "--spacing-md"]]);
});

const THEME = "@theme {\n  --color-ink: #111111;\n}\n";
const COPIED = "@theme {\n  --color-ink: #111111;\n  --spacing-inv-11: 11px;\n}\n";

async function project(settings: Record<string, unknown>, fn: (dir: string) => unknown) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "maddox-size-test-")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "maddox.config.json"), JSON.stringify({ theme: "theme.css", source: "src", ...settings }));
  writeFileSync(join(dir, "theme.css"), THEME);
  writeFileSync(join(dir, "src/card.tsx"), 'export const card = "p-inv-11";\n');
  git("init", "-q"); git("add", "."); git("commit", "-qm", "initial");
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const writeTheme = (dir: string, css: string, insist = false) => {
  writeFileSync(join(dir, "theme.css"), css);
  return claudeCodeHook(
    JSON.stringify({ cwd: dir, session_id: "s1", hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(dir, "theme.css") } }),
    { stateDir: join(dir, ".state"), insist }
  ) as { hookSpecificOutput?: { additionalContext: string }; decision?: string; reason?: string } | null;
};

test("a copied size is recognised whatever the token is called, and other lengths are left alone", () => {
  const added = { "--plan-space-sm": "7px", "--plan-font-title": "17px", "--plan-button-px": "17px", "--card-padding": "21px" };
  assert.deepEqual(names(INK, added).map(([n]) => n), Object.keys(added));
  assert.deepEqual(names(INK, { "--plan-radius": "11px", "--plan-border-width": "1px", "--sidebar-width": "15px", "--header-height": "18px", "--icon": "20px" }), []);
});

test("a copied size declared in :root, outside @theme, is seen, and ones that were already there are not", () =>
  project({ tailwindDefaults: "flag" }, (dir) => {
    const message = writeTheme(dir, THEME + ":root {\n  --plan-space-sm: 7px;\n}\n")?.hookSpecificOutput?.additionalContext ?? "";
    assert.match(message, /--plan-space-sm \(7px\)/);
  }));

test("the hook reports a copied size token once per session", () =>
  project({ tailwindDefaults: "flag" }, (dir) => {
    const message = writeTheme(dir, COPIED)?.hookSpecificOutput?.additionalContext ?? "";
    assert.match(message, /--spacing-inv-11 \(11px\)/);
    assert.match(message, /--spacing-2\.5/);
    assert.equal(writeTheme(dir, COPIED + "\n"), null);
  }));

test("with --insist the hook blocks on a copied size token", () =>
  project({ tailwindDefaults: "flag" }, (dir) => {
    assert.equal(writeTheme(dir, COPIED, true)?.decision, "block");
  }));

test("without flag the hook stays quiet, as before", () =>
  project({}, (dir) => {
    assert.equal(writeTheme(dir, COPIED), null);
  }));

async function checkCode(dir: string) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([createMaddoxMcpServer({ rootDir: dir }).connect(a), client.connect(b)]);
  try {
    return (await client.callTool({ name: "check_code", arguments: { file: "src/card.tsx" } })) as { content: { text: string }[]; structuredContent: Record<string, unknown> };
  } finally { await client.close(); }
}

test("check_code does not call a file clean without mentioning the copied size tokens behind it", () =>
  project({ tailwindDefaults: "flag" }, async (dir) => {
    assert.doesNotMatch((await checkCode(dir)).content[0].text, /size token/);
    writeFileSync(join(dir, "theme.css"), COPIED); // for example through sed, which no edit hook sees
    const out = await checkCode(dir);
    assert.match(out.content[0].text, /--spacing-inv-11 \(11px\)/);
    assert.deepEqual(out.structuredContent.copiedSizeTokens, [{ name: "--spacing-inv-11", value: "11px", nearest: "--spacing-2.5" }]);
  }));

test("outside git there is nothing to compare with, so nothing is said", () =>
  project({ tailwindDefaults: "flag" }, async (dir) => {
    rmSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "theme.css"), COPIED);
    assert.doesNotMatch((await checkCode(dir)).content[0].text, /size token/);
  }));
