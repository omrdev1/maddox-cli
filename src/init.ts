import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { CONFIG_FILE, resolveInside } from "./config.js";
import { hasComparableTokens, parseThemeCss } from "./groundTruth.js";

const COMMON_THEME_PATHS = [
  "src/app/globals.css",
  "app/globals.css",
  "src/styles/globals.css",
  "styles/globals.css",
  "src/index.css",
  "src/globals.css",
  "apps/web/app/globals.css",
  "apps/dashboard/app/globals.css",
  "theme.css",
];

const COMMON_SOURCE_DIRS = ["src", "app", "apps/dashboard", "apps/web"];
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".turbo", "dist", ".ua"]);

const RULES_MARKER = "<!-- maddox-rules -->";
const RULES_SNIPPET = `${RULES_MARKER}
## Design tokens (Maddox)
- Use only this project's design tokens for colours, font sizes and spacing. Do not write raw hex colours, pixel sizes or one-off spacing values. Before writing or editing UI styles, call the Maddox MCP \`get_design_tokens\` (or \`find_token\`) tool to find the right token.
- If a spec or request gives raw values (a hex colour, \`17px\`), map each one to the nearest token and say which you used. Sizes and spacing always go to the nearest existing step (17px becomes 16px or 18px): do not add size or spacing tokens, or use in-between classes such as \`p-4.5\`, unless the user asked for a new step. If no colour token is close (a status colour, say), add a named token for it to the theme file instead of using the raw value, and say so.
- After editing UI files, fix any token drift reported by the Maddox hook or \`check_code\` before finishing your turn. Do not add \`maddox-ignore\` comments unless the user asked for that exception.
`;

export interface InitOptions {
  cwd: string;
  dryRun?: boolean;
  yes?: boolean;
  theme?: string;
  source?: string;
  claudeSettings?: "local" | "shared" | "skip";
  mcp?: boolean;
  rules?: "claude" | "agents" | "cursor" | "skip";
  /** Writes `"tailwindDefaults": "flag"` into a new config. Off unless asked for. */
  tailwindDefaults?: "flag" | "ignore";
  /** Offers the git pre-commit hook. On unless `false` (`--no-pre-commit`). */
  preCommit?: boolean;
}

export interface PlannedAction {
  file: string;
  kind: "create" | "update" | "skip";
  summary: string;
  content?: string;
  /** Written with the executable bit set (a git hook must be executable). */
  executable?: boolean;
}

export interface InitResult {
  root: string;
  theme: string | null;
  source: string;
  dryRun: boolean;
  actions: PlannedAction[];
  /** True when the Tailwind default colour check could be turned on here but was not. */
  suggestTailwindDefaults?: boolean;
}

function findCssWithTokens(root: string): string | null {
  for (const rel of COMMON_THEME_PATHS) {
    const full = join(root, rel);
    if (!existsSync(full)) continue;
    try {
      const tokens = parseThemeCss(readFileSync(full, "utf8"));
      if (hasComparableTokens(tokens)) return rel;
    } catch {
      // ignore unreadable file
    }
  }

  // Fallback: shallow walk (depth 3) for any .css file with usable tokens
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && current.depth < 3) {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".css")) {
        try {
          const tokens = parseThemeCss(readFileSync(full, "utf8"));
          if (hasComparableTokens(tokens)) {
            return relative(root, full).replace(/\\/g, "/");
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

function detectSourceDir(root: string, themeRel: string | null): string {
  if (themeRel) {
    for (const candidate of COMMON_SOURCE_DIRS) {
      if (themeRel.startsWith(`${candidate}/`) && existsSync(join(root, candidate))) {
        return candidate;
      }
    }
  }
  for (const candidate of COMMON_SOURCE_DIRS) {
    if (existsSync(join(root, candidate))) return candidate;
  }
  return ".";
}

function hasLocalBinary(root: string): boolean {
  if (existsSync(join(root, "node_modules", ".bin", "maddox"))) return true;
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(pkg.dependencies?.["maddox-engine"] || pkg.devDependencies?.["maddox-engine"]);
  } catch {
    return false;
  }
}

/** The check reads Tailwind v4's palette, so it is only worth offering for a theme with an `@theme` block. */
function isTailwindTheme(root: string, themeRel: string): boolean {
  try {
    return /@theme\b/.test(readFileSync(join(root, themeRel), "utf8"));
  } catch {
    return false;
  }
}

const TAILWIND_QUESTION =
  "Also report Tailwind's own colours (like bg-red-500) that your theme doesn't define? (y/N) ";

export async function askTailwindDefaults(ask: (question: string) => Promise<string>): Promise<"flag" | undefined> {
  const answer = (await ask(TAILWIND_QUESTION)).trim().toLowerCase();
  return answer === "y" || answer === "yes" ? "flag" : undefined;
}

function planConfigFile(root: string, themeRel: string, sourceRel: string, tailwindDefaults?: "flag" | "ignore"): PlannedAction {
  const full = join(root, CONFIG_FILE);
  if (existsSync(full)) {
    return {
      file: CONFIG_FILE,
      kind: "skip",
      summary: "already exists (left unchanged)",
    };
  }
  const content =
    JSON.stringify(
      {
        project: basename(root),
        theme: themeRel,
        source: sourceRel,
        ...(tailwindDefaults === "flag" ? { tailwindDefaults } : {}),
      },
      null,
      2
    ) + "\n";
  return {
    file: CONFIG_FILE,
    kind: "create",
    summary: `theme="${themeRel}", source="${sourceRel}"`,
    content,
  };
}

function planClaudeHook(root: string, mode: "local" | "shared", localBin: boolean): PlannedAction {
  const rel = mode === "shared" ? ".claude/settings.json" : ".claude/settings.local.json";
  const full = join(root, rel);

  let existing: Record<string, unknown> = {};
  if (existsSync(full)) {
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      } else {
        return { file: rel, kind: "skip", summary: "existing file is not a JSON object (left unchanged)" };
      }
    } catch {
      return { file: rel, kind: "skip", summary: "existing file is not valid JSON (left unchanged)" };
    }
  }

  const hooks = (existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
    ? { ...(existing.hooks as Record<string, unknown>) }
    : {}) as Record<string, unknown>;
  const postToolUse = Array.isArray(hooks.PostToolUse) ? [...(hooks.PostToolUse as unknown[])] : [];

  const alreadyWired = JSON.stringify(postToolUse).includes("hook claude-code");
  if (alreadyWired) {
    return { file: rel, kind: "skip", summary: "Maddox PostToolUse hook already configured" };
  }

  if (!localBin) {
    return {
      file: rel,
      kind: "skip",
      summary:
        "maddox-engine is not installed locally (skipped to avoid slow npx runs on every edit). Run `npm install -D maddox-engine`, then re-run `npx maddox-engine init`.",
    };
  }

  const command = "./node_modules/.bin/maddox hook claude-code";
  postToolUse.push({
    matcher: "Edit|Write|MultiEdit",
    hooks: [{ type: "command", command }],
  });
  hooks.PostToolUse = postToolUse;

  const updated = { ...existing, hooks };
  return {
    file: rel,
    kind: existsSync(full) ? "update" : "create",
    summary: `add Claude Code PostToolUse hook (${command})`,
    content: JSON.stringify(updated, null, 2) + "\n",
  };
}

function planMcpConfig(root: string, localBin: boolean): PlannedAction {
  const rel = ".mcp.json";
  const full = join(root, rel);
  const serverEntry = localBin
    ? { command: "./node_modules/.bin/maddox", args: ["mcp"] }
    : { command: "npx", args: ["-y", "maddox-engine", "mcp"] };

  let existing: Record<string, unknown> = {};
  if (existsSync(full)) {
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      } else {
        return { file: rel, kind: "skip", summary: "existing file is not a JSON object (left unchanged)" };
      }
    } catch {
      return { file: rel, kind: "skip", summary: "existing file is not valid JSON (left unchanged)" };
    }
  }

  const mcpServers = (existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
    ? { ...(existing.mcpServers as Record<string, unknown>) }
    : {}) as Record<string, unknown>;

  if (mcpServers.maddox !== undefined) {
    return { file: rel, kind: "skip", summary: "maddox MCP server already configured" };
  }

  mcpServers.maddox = serverEntry;
  const updated = { ...existing, mcpServers };
  return {
    file: rel,
    kind: existsSync(full) ? "update" : "create",
    summary: `add maddox MCP server (${serverEntry.command} ${serverEntry.args.join(" ")})`,
    content: JSON.stringify(updated, null, 2) + "\n",
  };
}

const PRE_COMMIT_START = "# >>> maddox pre-commit (added by maddox init) >>>";
const PRE_COMMIT_END = "# <<< maddox pre-commit <<<";

function gitOut(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Offers the git pre-commit hook. It is only written where it is safe: a normal repository rooted here, with no
 * `core.hooksPath` (Husky and similar) and no hook of the user's own that this could break. Everywhere else it
 * says what to add by hand and leaves the files alone. Returns null when there is no git repository at all.
 */
function planPreCommitHook(root: string, localBin: boolean): PlannedAction | null {
  const rel = ".git/hooks/pre-commit";
  const command = localBin ? "./node_modules/.bin/maddox hook pre-commit" : "npx -y maddox-engine hook pre-commit";
  const byHand = `add \`${command}\` to your pre-commit hook`;

  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) {
    const top = gitOut(["rev-parse", "--show-toplevel"], root);
    if (!top) return null;
    return { file: rel, kind: "skip", summary: `this folder is inside a git repository rooted at ${top}; ${byHand} there` };
  }
  if (!statSync(dotGit).isDirectory()) {
    return { file: rel, kind: "skip", summary: `this is a git worktree or submodule (hooks are shared); ${byHand}` };
  }
  const hooksPath = gitOut(["config", "--get", "core.hooksPath"], root);
  if (hooksPath) {
    return { file: rel, kind: "skip", summary: `core.hooksPath is set (${hooksPath}), so a hook manager owns your hooks; ${byHand}` };
  }

  const full = join(dotGit, "hooks", "pre-commit");
  const block = `${PRE_COMMIT_START}\n${command} || exit 1\n${PRE_COMMIT_END}\n`;
  if (!existsSync(full)) {
    return {
      file: rel,
      kind: "create",
      summary: `block commits that add hardcoded values (${command})`,
      content: `#!/bin/sh\n${block}`,
      executable: true,
    };
  }

  const existing = readFileSync(full, "utf8");
  if (existing.includes(PRE_COMMIT_START) || /maddox(-engine)?\s+hook\s+pre-commit/.test(existing)) {
    return { file: rel, kind: "skip", summary: "Maddox pre-commit hook already installed" };
  }
  const firstLine = existing.split("\n", 1)[0] ?? "";
  const isShell = !firstLine.startsWith("#!") || /\b(ba|z)?sh\b/.test(firstLine);
  if (!isShell || /^\s*exec\s/m.test(existing)) {
    return { file: rel, kind: "skip", summary: `a pre-commit hook of your own already exists and can't be extended safely; ${byHand}` };
  }
  const separator = existing.endsWith("\n") ? "" : "\n";
  return {
    file: rel,
    kind: "update",
    summary: `add a Maddox block to your existing pre-commit hook (${command})`,
    content: `${existing}${separator}\n${block}`,
    executable: true,
  };
}

function planRulesFile(root: string, target: "claude" | "agents" | "cursor"): PlannedAction {
  const rel = target === "claude" ? "CLAUDE.md" : target === "agents" ? "AGENTS.md" : ".cursor/rules/maddox.mdc";
  const full = join(root, rel);
  if (existsSync(full)) {
    const current = readFileSync(full, "utf8");
    if (current.includes(RULES_MARKER)) {
      return { file: rel, kind: "skip", summary: "Maddox rules snippet already present" };
    }
    const separator = current.endsWith("\n") ? "\n" : "\n\n";
    return {
      file: rel,
      kind: "update",
      summary: "append short Maddox design-token rules snippet",
      content: `${current}${separator}${RULES_SNIPPET}`,
    };
  }
  return {
    file: rel,
    kind: "create",
    summary: "create with short Maddox design-token rules snippet",
    content: RULES_SNIPPET,
  };
}

function detectDefaultRulesTarget(root: string): "claude" | "agents" | "cursor" {
  if (existsSync(join(root, "CLAUDE.md"))) return "claude";
  if (existsSync(join(root, "AGENTS.md"))) return "agents";
  if (existsSync(join(root, ".cursor"))) return "cursor";
  return "claude";
}

export function planInit(options: InitOptions): InitResult {
  const root = resolve(options.cwd);
  const theme = options.theme
    ? relative(root, resolveInside(root, options.theme)).replace(/\\/g, "/")
    : findCssWithTokens(root);
  const source = options.source
    ? relative(root, resolveInside(root, options.source)).replace(/\\/g, "/") || "."
    : detectSourceDir(root, theme);

  const actions: PlannedAction[] = [];
  if (!theme) {
    return { root, theme: null, source, dryRun: Boolean(options.dryRun), actions };
  }

  const localBin = hasLocalBinary(root);
  const config = planConfigFile(root, theme, source, options.tailwindDefaults);
  actions.push(config);
  const suggestTailwindDefaults =
    config.kind === "create" && options.tailwindDefaults === undefined && isTailwindTheme(root, theme);

  const claudeMode = options.claudeSettings ?? "local";
  if (claudeMode !== "skip") {
    actions.push(planClaudeHook(root, claudeMode, localBin));
  }

  if (options.mcp !== false) {
    actions.push(planMcpConfig(root, localBin));
  }

  const rulesMode = options.rules ?? detectDefaultRulesTarget(root);
  if (rulesMode !== "skip") {
    actions.push(planRulesFile(root, rulesMode));
  }

  if (options.preCommit !== false) {
    const preCommit = planPreCommitHook(root, localBin);
    if (preCommit) actions.push(preCommit);
  }

  return { root, theme, source, dryRun: Boolean(options.dryRun), actions, suggestTailwindDefaults };
}

export function applyInit(result: InitResult): void {
  if (result.dryRun) return;
  for (const action of result.actions) {
    if (action.kind === "skip" || action.content === undefined) continue;
    const full = resolveInside(result.root, action.file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, action.content, "utf8");
    if (action.executable) chmodSync(full, 0o755);
  }
}

export function formatInitPlan(result: InitResult): string {
  if (!result.theme) {
    return (
      `Could not find a CSS file with @theme or :root design tokens in ${result.root}.\n` +
      `Pass one explicitly: maddox init --theme path/to/globals.css`
    );
  }
  const header = result.dryRun ? "Maddox init (dry run — no files written):" : "Maddox init:";
  const lines = [header];
  for (const a of result.actions) {
    const tag = a.kind === "create" ? "[create]" : a.kind === "update" ? "[update]" : "[skip]  ";
    lines.push(`  ${tag} ${a.file} — ${a.summary}`);
  }
  if (result.suggestTailwindDefaults) {
    lines.push(
      `Tip: Maddox can also report Tailwind's own colours (like bg-red-500) that your theme doesn't define, and font sizes and spacing that are off Tailwind's default scales (like px-[18px]). ` +
        `Add "tailwindDefaults": "flag" to ${CONFIG_FILE}.`
    );
  }
  return lines.join("\n");
}

export async function runInitInteractive(options: InitOptions): Promise<InitResult> {
  const result = planInit(options);
  if (!result.theme || result.dryRun || options.yes || !input.isTTY) {
    if (result.theme && !result.dryRun) applyInit(result);
    return result;
  }

  const rl = createInterface({ input, output });
  try {
    let plan = result;
    if (result.suggestTailwindDefaults) {
      // "ignore" records that the question was answered, so the tip is not repeated after a "no".
      const choice = (await askTailwindDefaults((q) => rl.question(q))) ?? "ignore";
      plan = planInit({ ...options, tailwindDefaults: choice });
    }
    output.write(`${formatInitPlan(plan)}\n\n`);
    const kept: PlannedAction[] = [];
    for (const action of plan.actions) {
      if (action.kind === "skip") {
        kept.push(action);
        continue;
      }
      const answer = (await rl.question(`Apply [${action.kind}] ${action.file}? (Y/n) `)).trim().toLowerCase();
      if (answer === "" || answer === "y" || answer === "yes") {
        kept.push(action);
      } else {
        kept.push({ file: action.file, kind: "skip", summary: "skipped by user" });
      }
    }
    const finalResult: InitResult = { ...plan, actions: kept };
    applyInit(finalResult);
    return finalResult;
  } finally {
    rl.close();
  }
}
