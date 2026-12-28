import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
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
  /** Tools to set up besides the ones the project already shows signs of (`--tools`). */
  tools?: McpTool[];
  /** Strict checking (`"tailwindDefaults"`) in a new config. "flag" for a Tailwind v4 theme unless this says otherwise. */
  tailwindDefaults?: "flag" | "ignore";
  /** Offers the git pre-commit hook. On unless `false` (`--no-pre-commit`). */
  preCommit?: boolean;
}

export interface PlannedAction {
  file: string;
  kind: "create" | "update" | "skip";
  summary: string;
  content?: string;
  /** The part of `content` that is Maddox's, to print when the file can't be written. All of it when not set. */
  addition?: string;
  /** Written with the executable bit set (a git hook must be executable). */
  executable?: boolean;
}

export interface InitResult {
  root: string;
  theme: string | null;
  source: string;
  dryRun: boolean;
  /** Set when Maddox is not installed in the project: how to install it, which is better than the pinned npx commands. */
  installFirst?: string;
  actions: PlannedAction[];
  /** True when strict checking was turned on without being asked for, so the output says so. */
  strictByDefault?: boolean;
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

/** The script behind the `maddox` command, inside the folder it is installed in. */
const CLI_SCRIPT = "node_modules/maddox-engine/dist/cli.js";

/** `start` and the folders above it, up to the repository root. Never the home folder, unless init runs in it. */
function projectDirs(start: string): string[] {
  const dirs = [start];
  for (let dir = start; !existsSync(join(dir, ".git")); ) {
    const parent = dirname(dir);
    if (parent === dir || parent === homedir()) break;
    dirs.push(parent);
    dir = parent;
  }
  return dirs;
}

/**
 * The folder whose node_modules really holds maddox-engine, or null. In an npm workspace that is the repository root,
 * not the package that lists it, so a package.json entry alone proves nothing.
 */
function findInstall(root: string): string | null {
  const has = (dir: string) =>
    existsSync(join(dir, "node_modules", ".bin", "maddox")) && existsSync(join(dir, CLI_SCRIPT));
  return projectDirs(root).find(has) ?? null;
}

/** The binary in `install`, as a relative path that works from `from`. */
function binPath(from: string, install: string): string {
  const up = relative(from, install).replace(/\\/g, "/");
  return `${up === "" ? "." : up.startsWith("..") ? up : `./${up}`}/node_modules/.bin/maddox`;
}

/** What to run to get a local copy: a plain install when package.json already lists it. */
function installAdvice(root: string): string {
  const pm = projectDirs(root).some((dir) => existsSync(join(dir, "pnpm-lock.yaml"))) ? "pnpm" : "npm";
  let listed = false;
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    listed = Boolean(pkg.dependencies?.["maddox-engine"] || pkg.devDependencies?.["maddox-engine"]);
  } catch {
    // No readable package.json: nothing is listed.
  }
  return listed
    ? `maddox-engine is in package.json but not installed. Run \`${pm} install\``
    : `maddox-engine is not installed in this project. Run \`${pm === "pnpm" ? "pnpm add -D" : "npm install -D"} maddox-engine\``;
}

/** The check reads Tailwind v4's palette, so it is only turned on for a theme with an `@theme` block. */
function isTailwindTheme(root: string, themeRel: string): boolean {
  try {
    return /@theme\b/.test(readFileSync(join(root, themeRel), "utf8"));
  } catch {
    return false;
  }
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
        ...(tailwindDefaults ? { tailwindDefaults } : {}),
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

/** This package's own version: what the npx commands init writes are pinned to. */
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const PINNED = `maddox-engine@${VERSION}`;

/** Compares exact versions: negative when `a` is older. Null when either is not one (`latest`, `^0.15.0`, or none). */
function compareVersions(a: string | undefined, b: string): number | null {
  const [x, y] = [a, b].map((v) => /^(\d+)\.(\d+)\.(\d+)(?:-\S+)?$/.exec(v ?? "")?.slice(1).map(Number));
  if (!x || !y) return null;
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** What is wrong with the version an existing npx command asks for, or null. */
function versionProblem(line: string): string | null {
  const spec = /(?:^|[\s"'])maddox-engine(?:@([^\s"']+))?(?=[\s"']|$)/.exec(line);
  if (!spec) return null;
  const order = compareVersions(spec[1], VERSION);
  if (order === null) return "it is not pinned to an exact version";
  return order < 0 ? `it is pinned to ${spec[1]}, which is older than this ${VERSION}` : null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A command and its arguments as one line, for spotting Maddox in entries written in either form. */
const commandLine = (entry: Record<string, unknown>) =>
  [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].filter((part) => typeof part === "string").join(" ");

/** The Maddox PostToolUse hook in a Claude Code settings file, if it has one. */
function findClaudeHook(settingsPath: string): Record<string, unknown> | undefined {
  try {
    const groups: unknown = JSON.parse(readFileSync(settingsPath, "utf8"))?.hooks?.PostToolUse;
    return (Array.isArray(groups) ? groups : [])
      .flatMap((group: unknown): unknown[] => (isObject(group) && Array.isArray(group.hooks) ? group.hooks : []))
      .filter(isObject)
      .find((hook) => commandLine(hook).includes("hook claude-code"));
  } catch {
    return undefined;
  }
}

/** Why an existing entry's path to the installed copy fails, or null when nothing looks wrong. */
function brokenPath(entry: Record<string, unknown>): string | null {
  const paths = [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
  for (const part of paths) {
    const path = typeof part === "string" ? /^(?:\.\.?\/)*node_modules\/\S+/.exec(part)?.[0] ?? (isAbsolute(part) ? part : null) : null;
    if (!path || !path.includes("node_modules")) continue;
    if (!isAbsolute(path)) return "its path is relative, so it fails when the tool is started in a subfolder";
    if (!existsSync(path)) return `it points to ${path}, which does not exist`;
  }
  return null;
}

/**
 * The Claude Code hook. It runs `node` on the package's own script with an argument list, the form Claude Code documents
 * for paths with spaces and for Windows, where the files in node_modules/.bin can't be started directly.
 */
function planClaudeHook(root: string, mode: "local" | "shared", install: string | null): PlannedAction {
  const shared = ".claude/settings.json";
  const local = ".claude/settings.local.json";
  const rel = mode === "shared" ? shared : local;
  const full = join(root, rel);

  let existing: Record<string, unknown> = {};
  if (existsSync(full)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
      if (!isObject(parsed)) return { file: rel, kind: "skip", summary: "existing file is not a JSON object (left unchanged)" };
      existing = parsed;
    } catch {
      return { file: rel, kind: "skip", summary: "existing file is not valid JSON (left unchanged)" };
    }
  }

  // The local file is personal, and one at the repository root also serves sessions started in a subfolder, where
  // ${CLAUDE_PROJECT_DIR} is that subfolder. The shared file is only read from its own folder, and can't hold a personal path.
  const args = (install: string, inShared = mode === "shared") => [
    inShared
      ? ["${CLAUDE_PROJECT_DIR}", relative(root, install).replace(/\\/g, "/"), CLI_SCRIPT].filter(Boolean).join("/")
      : join(install, CLI_SCRIPT),
    "hook",
    "claude-code",
  ];

  // Claude Code also reads the local file at the repository root, so a hook there already covers this folder.
  for (const path of new Set([full, join(root, shared), join(root, local), join(projectDirs(root).at(-1)!, local)])) {
    const hook = findClaudeHook(path);
    if (!hook) continue;
    const where = path === full ? "" : ` in ${path}`;
    const problem = /\bnpx\b/.test(commandLine(hook)) ? "it goes through npx, which is slow on every edit" : brokenPath(hook);
    if (!problem) return { file: rel, kind: "skip", summary: `Maddox PostToolUse hook already configured${where}` };
    const fix = install
      ? `Set its "command" to "node" and its "args" to ${JSON.stringify([...args(install, path === join(root, shared)), ...(commandLine(hook).includes("--insist") ? ["--insist"] : [])])}`
      : `${installAdvice(root)}, then re-run \`npx maddox-engine init\``;
    return { file: rel, kind: "skip", summary: `Maddox PostToolUse hook already configured${where} (left unchanged), but ${problem}. ${fix}` };
  }

  if (!install) {
    return {
      file: rel,
      kind: "skip",
      summary: `${installAdvice(root)}, then re-run \`npx maddox-engine init\` (skipped to avoid slow npx runs on every edit)`,
    };
  }

  const added = { matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command: "node", args: args(install) }] };
  const hooks = isObject(existing.hooks) ? { ...existing.hooks } : {};
  hooks.PostToolUse = [
    ...(Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : []),
    added,
  ];
  return {
    file: rel,
    kind: existsSync(full) ? "update" : "create",
    summary: `add Claude Code PostToolUse hook (node ${args(install).join(" ")})`,
    content: JSON.stringify({ ...existing, hooks }, null, 2) + "\n",
    addition: JSON.stringify({ hooks: { PostToolUse: [added] } }),
  };
}

/**
 * The MCP server entry, the same for every tool. Each tool starts the server from its own choice of folder, often the
 * subfolder it was opened in, where a relative path fails. `npx -c` puts the project's own copy on the path from any
 * folder in it, so that copy runs whatever its version, with no download. Only without one does the pinned version run.
 * `--call=` stops the inner npx from inheriting the outer one's `-c`.
 */
const MCP_ENTRY = { command: "npx", args: ["-c", `maddox mcp || npx --call= -y ${PINNED} mcp`] };
const MCP_SUMMARY = `add maddox MCP server (${commandLine(MCP_ENTRY)})`;
const CODEX_KEYS = `command = "npx"\nargs = [${MCP_ENTRY.args.map((arg) => JSON.stringify(arg)).join(", ")}]\n`;

/** Tools that read MCP servers from a file of their own in the project, and what shows that a project uses the tool. */
export const MCP_TOOLS = {
  cursor: { file: ".cursor/mcp.json", signs: [".cursor", ".cursorrules"] },
  codex: { file: ".codex/config.toml", signs: [".codex"] },
  // Windsurf became Devin Desktop in June 2026.
  windsurf: { file: ".devin/mcp_config.json", signs: [".devin", ".windsurf", ".windsurfrules"] },
  // `.agents` on its own is no sign: other tools keep skills there.
  antigravity: { file: ".agents/mcp_config.json", signs: [".agents/mcp_config.json", ".agents/rules", ".agent"] },
} as const;
export type McpTool = keyof typeof MCP_TOOLS;

/** The version of the copy in `install`. */
function installedVersion(install: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(install, dirname(CLI_SCRIPT), "..", "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/** What is wrong with an MCP entry that is already there, or null. */
function entryProblem(entry: Record<string, unknown>, install: string | null): string | null {
  const line = commandLine(entry);
  const spec = /(?:^|\s)maddox-engine(?:@(\S+))?(?=\s|$)/.exec(line);
  if (!spec) return brokenPath(entry);
  if (!install) return versionProblem(line);
  if (line.includes("maddox mcp ||")) return null;
  if (compareVersions(spec[1], VERSION) === null) return "it is not pinned to an exact version";
  const installed = installedVersion(install);
  return spec[1] === installed ? null : `it names ${spec[1]}, but ${installed ?? "another version"} is installed, so npx downloads ${spec[1]} and uses that`;
}

/** The skip message for an entry that is already there, with what to change when it needs it. */
function existingEntry(file: string, entry: Record<string, unknown>, install: string | null, wanted: string): PlannedAction {
  const problem = entryProblem(entry, install);
  const advice = problem ? ` (left unchanged), but ${problem}. Change its command and args to ${wanted}` : "";
  return { file, kind: "skip", summary: `maddox MCP server already configured${advice}` };
}

function planMcpJson(root: string, file: string, install: string | null): PlannedAction {
  const full = join(root, file);
  const byHand = (why: string): PlannedAction => ({
    file,
    kind: "skip",
    summary: `${why} (left unchanged). Add this to its "mcpServers" yourself: ${JSON.stringify({ maddox: MCP_ENTRY })}`,
  });

  let existing: Record<string, unknown> = {};
  if (existsSync(full)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
      if (!isObject(parsed)) return byHand("existing file is not a JSON object");
      existing = parsed;
    } catch {
      return byHand("existing file is not plain JSON");
    }
  }
  const servers = existing.mcpServers ?? {};
  if (!isObject(servers)) return byHand('"mcpServers" in the existing file is not an object');
  if (servers.maddox !== undefined) {
    return existingEntry(file, isObject(servers.maddox) ? servers.maddox : {}, install, JSON.stringify(MCP_ENTRY));
  }
  return {
    file,
    kind: existsSync(full) ? "update" : "create",
    summary: MCP_SUMMARY,
    content: JSON.stringify({ ...existing, mcpServers: { ...servers, maddox: MCP_ENTRY } }, null, 2) + "\n",
    addition: JSON.stringify({ mcpServers: { maddox: MCP_ENTRY } }),
  };
}

/** Codex reads TOML. Its table is added at the end, so the file's own text and comments are never touched. */
function planCodexConfig(root: string, file: string, install: string | null): PlannedAction {
  const full = join(root, file);
  const table = `[mcp_servers.maddox]\n${CODEX_KEYS}`;
  const current = existsSync(full) ? readFileSync(full, "utf8") : "";
  const header = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*["']?maddox["']?[ \t]*\]/m.exec(current);
  if (header) {
    const body = current.slice(header.index + header[0].length).split(/^[ \t]*\[/m)[0];
    const strings = (text = "") => [...text.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((m) => m[1] ?? m[2]);
    const entry = {
      command: strings(/^[ \t]*command[ \t]*=.*$/m.exec(body)?.[0])[0],
      args: strings(/^[ \t]*args[ \t]*=[ \t]*\[[^\]]*\]/m.exec(body)?.[0]),
    };
    return existingEntry(file, entry, install, CODEX_KEYS.trimEnd().replace("\n", " and "));
  }
  // A second definition would make the whole file invalid, so any other way of writing one is left to the user.
  if (/maddox/i.test(current) || /^[ \t]*["']?mcp_servers["']?[ \t]*[.=]/m.test(current)) {
    return { file, kind: "skip", summary: `it may already set up MCP servers in another form (left unchanged). If maddox is not there, add:\n${table.trimEnd().replace(/^/gm, "             ")}` };
  }
  const gap = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  return { file, kind: current === "" ? "create" : "update", summary: `${MCP_SUMMARY}. Codex reads it once you trust the project`, content: `${current}${gap}${table}`, addition: table };
}

const PRE_COMMIT_START = "# >>> maddox pre-commit (added by maddox init) >>>";
const PRE_COMMIT_END = "# <<< maddox pre-commit <<<";

const LOCAL_BIN = "./node_modules/.bin/maddox";
// Every line init has ever put between its markers. Anything else there was edited by someone, and is left alone.
const WRITTEN_BY_INIT =
  /^(?:\.\/node_modules\/\.bin\/maddox hook pre-commit|npx -y maddox-engine(?:@\S+)? hook pre-commit|if \[ -x \.\/node_modules\/\.bin\/maddox \]; then \.\/node_modules\/\.bin\/maddox hook pre-commit; else npx -y maddox-engine@\S+ hook pre-commit; fi) \|\| exit 1$/;

const shellQuote = (path: string) => (/^[\w./@-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`);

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
function planPreCommitHook(root: string, install: string | null): PlannedAction | null {
  const rel = ".git/hooks/pre-commit";
  // Git runs hooks from the top of the repository, so the path starts there. Git also resolves symlinks in that folder.
  const commandFrom = (top: string) =>
    install
      ? `${shellQuote(binPath(realpathSync(top), realpathSync(install)))} hook pre-commit`
      : `if [ -x ${LOCAL_BIN} ]; then ${LOCAL_BIN} hook pre-commit; else npx -y ${PINNED} hook pre-commit; fi`;
  const command = commandFrom(root);
  const byHand = `add \`${command}\` to your pre-commit hook`;

  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) {
    const top = gitOut(["rev-parse", "--show-toplevel"], root);
    if (!top) return null;
    return { file: rel, kind: "skip", summary: `this folder is inside a git repository rooted at ${top}; add \`${commandFrom(top)}\` to your pre-commit hook there` };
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
  const start = existing.indexOf(PRE_COMMIT_START);
  if (start !== -1) {
    const bodyStart = start + PRE_COMMIT_START.length + 1;
    const end = existing.indexOf(PRE_COMMIT_END, bodyStart);
    const current = end === -1 ? "" : existing.slice(bodyStart, end).trimEnd();
    if (current === `${command} || exit 1`) return { file: rel, kind: "skip", summary: "Maddox pre-commit hook already installed" };
    if (!WRITTEN_BY_INIT.test(current)) {
      return { file: rel, kind: "skip", summary: `the Maddox block in your pre-commit hook was edited (left unchanged). The current line is \`${command} || exit 1\`` };
    }
    const pinned = /maddox-engine@(\S+)/.exec(current)?.[1];
    if (!install && (compareVersions(pinned, VERSION) ?? 0) > 0) {
      return { file: rel, kind: "skip", summary: `Maddox pre-commit hook already installed, pinned to ${pinned}, which is newer than this ${VERSION}` };
    }
    return {
      file: rel,
      kind: "update",
      summary: `refresh the Maddox block, nothing else in the file:\n             - ${current}\n             + ${command} || exit 1`,
      content: `${existing.slice(0, bodyStart)}${command} || exit 1\n${existing.slice(end)}`,
      addition: block,
    };
  }
  const own = /^.*\bmaddox(?:-engine(?:@[^\s"']+)?)?["']?\s+hook\s+pre-commit.*$/m.exec(existing)?.[0];
  if (own !== undefined) {
    const problem = versionProblem(own);
    const fix = install ? `Change it to \`${command}\`` : `Change it to use \`${PINNED}\``;
    return { file: rel, kind: "skip", summary: `Maddox pre-commit hook already installed${problem ? ` in a line of your own (left unchanged), but ${problem}. ${fix}` : ""}` };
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
    addition: block,
    executable: true,
  };
}

// Without this, Cursor only uses a rule when someone names it in the chat.
const CURSOR_FRONTMATTER = "---\nalwaysApply: true\n---\n\n";

function planRulesFile(root: string, target: RulesFile): PlannedAction {
  const rel = target === "claude" ? "CLAUDE.md" : target === "agents" ? "AGENTS.md" : ".cursor/rules/maddox.mdc";
  const full = join(root, rel);
  if (existsSync(full)) {
    const current = readFileSync(full, "utf8");
    if (current.includes(RULES_MARKER)) {
      const ignored = target === "cursor" && !current.startsWith("---");
      const advice = ", but Cursor does not apply it on its own. Add these three lines at the very top: `---`, `alwaysApply: true`, `---`";
      return { file: rel, kind: "skip", summary: `Maddox rules snippet already present${ignored ? advice : ""}` };
    }
    const separator = current.endsWith("\n") ? "\n" : "\n\n";
    return {
      file: rel,
      kind: "update",
      summary: "append short Maddox design-token rules snippet",
      content: `${current}${separator}${RULES_SNIPPET}`,
      addition: RULES_SNIPPET,
    };
  }
  return {
    file: rel,
    kind: "create",
    summary: "create with short Maddox design-token rules snippet",
    content: target === "cursor" ? CURSOR_FRONTMATTER + RULES_SNIPPET : RULES_SNIPPET,
  };
}

type RulesFile = "claude" | "agents" | "cursor";

/** The rules files that reach every tool in use. All five tools read AGENTS.md, but Claude Code only without a CLAUDE.md. */
function defaultRulesFiles(root: string, tools: McpTool[]): RulesFile[] {
  const read = (dir: string, file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : null);
  const needAgents = tools.some((tool) => tool !== "windsurf"); // Windsurf, now Devin, reads CLAUDE.md as well
  const claude = read(root, "CLAUDE.md");
  if (claude !== null) {
    if (/(?:^|\s)@(?:\.\/)?AGENTS\.md\b/.test(claude)) return ["agents"];
    return needAgents ? ["claude", "agents"] : ["claude"];
  }
  if (needAgents && projectDirs(root).some((dir) => read(dir, "CLAUDE.md") !== null)) return ["claude", "agents"];
  if (existsSync(join(root, "AGENTS.md"))) return ["agents"];
  if (existsSync(join(root, ".cursor")) && tools.every((tool) => tool === "cursor" || tool === "windsurf")) return ["cursor"];
  return tools.length > 0 ? ["agents"] : ["claude"];
}

/** True when writing `file` would leave the project through a link, or something other than a folder is in the way. */
function outOfReach(root: string, file: string): boolean {
  try {
    resolveInside(root, file);
    // Whatever exists on the way must be usable: a link to nowhere, or a file where a folder belongs, throws here.
    const parts = file.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const path = join(root, ...parts.slice(0, n));
      if (!lstatSync(path, { throwIfNoEntry: false })) return false;
      if (n < parts.length ? !statSync(path).isDirectory() : !statSync(path).isFile()) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Skips a file init can't write safely, and prints what to add, so the rest of the setup still happens. */
function skipOutOfReach(root: string, action: PlannedAction): PlannedAction {
  if (action.kind === "skip" || action.content === undefined || !outOfReach(root, action.file)) return action;
  const text = (action.addition ?? action.content).trimEnd().replace(/^/gm, "             ");
  return {
    file: action.file,
    kind: "skip",
    summary: `it is a link, or is reached through one, that leads outside the project, or a file is in the way (left unchanged). Add this yourself:\n${text}`,
  };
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

  const install = findInstall(root);
  const strict = options.tailwindDefaults === undefined && isTailwindTheme(root, theme);
  const config = skipOutOfReach(root, planConfigFile(root, theme, source, strict ? "flag" : options.tailwindDefaults));
  actions.push(config);
  const strictByDefault = strict && config.kind === "create";

  const tools = (Object.keys(MCP_TOOLS) as McpTool[]).filter(
    (tool) =>
      options.tools?.includes(tool) ||
      (tool === "cursor" && options.rules === "cursor") ||
      MCP_TOOLS[tool].signs.some((sign) => existsSync(join(root, sign)))
  );

  const claudeMode = options.claudeSettings ?? "local";
  if (claudeMode !== "skip") {
    actions.push(planClaudeHook(root, claudeMode, install));
  }

  if (options.mcp !== false) {
    actions.push(planMcpJson(root, ".mcp.json", install));
    for (const tool of tools) {
      const { file } = MCP_TOOLS[tool];
      actions.push(tool === "codex" ? planCodexConfig(root, file, install) : planMcpJson(root, file, install));
    }
  }

  const rules = options.rules === undefined ? defaultRulesFiles(root, tools) : options.rules === "skip" ? [] : [options.rules];
  actions.push(...rules.map((target) => planRulesFile(root, target)));

  if (options.preCommit !== false) {
    const preCommit = planPreCommitHook(root, install);
    if (preCommit) actions.push(preCommit);
  }

  return { root, theme, source, dryRun: Boolean(options.dryRun), actions: actions.map((action) => skipOutOfReach(root, action)), strictByDefault, ...(install ? {} : { installFirst: installAdvice(root) }) };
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
  if (result.installFirst) {
    lines.push(
      `  Recommended first: ${result.installFirst}, then \`npx maddox-engine init\` again. Your lockfile then fixes every version, ` +
        `and the Claude Code hook can be added. Otherwise the commands below run ${PINNED} through npx.`
    );
  }
  for (const a of result.actions) {
    const tag = a.kind === "create" ? "[create]" : a.kind === "update" ? "[update]" : "[skip]  ";
    lines.push(`  ${tag} ${a.file} — ${a.summary}`);
  }
  if (result.strictByDefault) {
    lines.push(
      `Strict checking is on: Tailwind's own colours (like bg-red-500) that your theme doesn't define, and sizes off Tailwind's scale (like px-[18px]), are reported as drift. ` +
        `If you use those on purpose, set "tailwindDefaults": "ignore" in ${CONFIG_FILE}.`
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
    output.write(`${formatInitPlan(result)}\n\n`);
    const kept: PlannedAction[] = [];
    for (const action of result.actions) {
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
    const finalResult: InitResult = { ...result, actions: kept };
    applyInit(finalResult);
    return finalResult;
  } finally {
    rl.close();
  }
}
