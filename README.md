# maddox

Checks source code, or a live deployed page, for colours, font sizes and spacing that drift from your own design tokens, and names the token to use. It can also check motion values and component states, if you give it a motion token file or a state contract.

This is the open-source scanning engine behind [Maddox Engine](https://www.maddoxengine.com) — the same code the hosted dashboard and GitHub Action run, extracted so you can run it locally or in CI with no account required.

To see it work before installing anything, [try the Lens playground](https://www.maddoxengine.com/lens) (hover an element, see what it is made of, snap it to the right token) or [scan a public page](https://www.maddoxengine.com/quick-scan).

## What it checks

- **Colors** — hex, `rgb()`, `hsl()` and `oklch()` values in your source (or a live page's rendered HTML/CSS), matched against your `@theme` tokens by exact value, then by RGB distance for near-misses. With [strict checking](#tailwind-default-colours), also Tailwind's own colours that your theme doesn't define.
- **Font sizes and spacing** — font size, padding, margin and gap, matched against the steps your theme declares. If it declares none, they are only checked with strict checking, against Tailwind's scale, and the report tells you when they were skipped.
- **Motion** — durations and easings used in code, checked against your real motion tokens (duration against duration, ease against ease — never cross-compared). Source-scan only; see `--url` below.
- **Component states** — an explicit contract you write yourself (a JSON file naming which states each kind of component must cover: `disabled`, `loading`, `error`, and so on). Confirms the state is referenced in the file; it doesn't verify it renders correctly — that's a static source check, not a visual one. Source-scan only.

This is a source-code and rendered-output scanner, not a pixel/DOM visual-regression tool. It checks the values in your code against the tokens that are supposed to govern them, so it catches a colour that is one shade off, which looks the same in a screenshot.

**What it does not check:**

- Whether a token is the right one. A success badge turned grey with a real grey token is clean to Maddox.
- A raw value that equals a token exactly. It counts as a match, even though the token's name was not used.
- Radius, width, height and shadow sizes, percentages, viewport units and `calc()`.
- Files other than `.ts`, `.tsx`, `.js`, `.jsx` and `.css`, so not Vue or Svelte components, and the palette in a Tailwind v3 `tailwind.config.js`.
- Classes built at runtime (`bg-${color}-500`).

It also does not write better code for you. The rules `maddox init` adds tell your coding agent what to do; Maddox shows whether it did.

## On real projects

With `--tailwind-defaults flag`, run on the components of two public projects (maddox-engine 0.14.1, 10 December 2026):

| Project | Tailwind default colours the theme doesn't define | Raw hex |
|---|---|---|
| vercel/chatbot (`a8989b5`, formerly ai-chatbot) | 68, in 15 of 34 files | 4 |
| shadcn-ui/ui `apps/v4` (`c666d3c`) | 21, in 9 of 20 files | 0 |

These are things to review, not necessarily bugs. [See an example and how it was measured](https://www.maddoxengine.com/real-world), or run it yourself:

```bash
git clone https://github.com/vercel/chatbot
cd chatbot && git checkout a8989b5
npx maddox-engine@0.14.1 components app/globals.css --tailwind-defaults flag
```

## Usage

```bash
npx maddox-engine <target-source-dir> <path-to-globals.css-with-@theme-block> [options]
```

Options:

- `--project <name>` — project name (defaults to the target directory's basename, or the URL's hostname in `--url` mode)
- `--motion <path>` — path to a JSON file of motion tokens (e.g. a vendored copy of your motion-tokens export)
- `--states <path>` — path to a state-contract JSON file (see below). No effect in `--url` mode.
- `--tokens-studio <path>` — path to a Tokens Studio / W3C Design Tokens JSON export (see below); merged with, and taking precedence over, `@theme` on any path both define
- `--figma-file <file-key>` — pull color/spacing tokens from a Figma file's Variables (see below); requires an Enterprise Figma plan
- `--url <page-url>` — scan a deployed page instead of local source (see below); pass a placeholder like `-` for `<target-source-dir>` when using this alone
- `--apply-fixes` — write near-miss color/font-size/spacing suggestions back into source files (see below); not available with `--url`
- `--format text|json|markdown` — output format (default: `text`)
- `--fail-below <0-100>` — exit non-zero if the drift health score falls below this threshold; omit to never fail (unless your workspace has [central rules](#central-rules-scale))
- `--api-key <key>` — upload the result to Maddox Cloud (see below); the `MADDOX_API_KEY` environment variable does the same and is the safer choice, because a flag value can end up in shell history

- `--tailwind-defaults ignore|flag` — whether to report Tailwind's own default colours, and arbitrary spacing and font sizes that are off Tailwind's default scales, when your theme does not define its own (default: `ignore`; see [Tailwind default colours](#tailwind-default-colours))
- `--exclude <glob>` — skip matching files or directories (repeatable); a `.maddoxignore` file in the target directory (one glob per line) is applied too. Test, spec, story and mock files are skipped by default.

### Project config

Put a `maddox.config.json` at your project root and run `npx maddox-engine` with no paths. Command-line flags still override it. If you pass paths, the config is not read, so pass `--tailwind-defaults flag` as well if you use strict checking.

```json
{
  "theme": "app/globals.css",
  "source": "app",
  "motion": "motion-tokens.json",
  "states": "state-contract.json",
  "tokensStudio": "tokens.json",
  "exclude": ["legacy/**"],
  "project": "web",
  "tailwindDefaults": "flag",
  "ignoreComments": "flag"
}
```

Only `theme` is required. `source` defaults to the folder holding the config, and `project` to that folder's name. Paths are relative to the config file and must stay inside the project. Maddox looks for the config in the current folder and its parents, stopping at the repository root.

### Checking one file

```bash
npx maddox-engine check app/components/Card.tsx
cat proposed.css | npx maddox-engine check app/styles/card.css --stdin --format json
```

Checks one file, or proposed content passed on stdin, against the tokens in `maddox.config.json`, with the same rules as a full scan (test, story and ignored files are skipped). It prints only drift, with the nearest token and suggested fix. Local only: it never uploads and never reads your API key. Exit codes: `0` no drift or the file is skipped, `1` drift found, `2` the check could not run.

### Agent and commit hooks

#### Claude Code (`PostToolUse`)

Runs after `Edit`, `Write` or `MultiEdit` and tells the agent only about newly introduced drift in that edit (never repeating the same finding in a session, and staying silent on non-style files or missing config). `maddox init` adds it for you. To add it by hand, put this in `.claude/settings.json` in a project with `maddox.config.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["${CLAUDE_PROJECT_DIR}/node_modules/maddox-engine/dist/cli.js", "hook", "claude-code"]
          }
        ]
      }
    ]
  }
}
```

`${CLAUDE_PROJECT_DIR}` is the folder you start Claude Code in, so the hook works from any subfolder, with spaces in the path and on Windows. In an npm workspace the package is in the repository root, so the path from an app is `${CLAUDE_PROJECT_DIR}/../../node_modules/...`. In `.claude/settings.local.json`, use the full path to `cli.js` instead, as `init` does: Claude Code also reads that file from the repository root when you start it in a subfolder. An older entry that runs `./node_modules/.bin/maddox` fails from a subfolder; run `init` again and it prints what to change.

Add `"--insist"` to the end of `args` to return a `"block"` decision so Claude addresses the drift before continuing. Install `maddox-engine` as a dev dependency (`npm install -D maddox-engine`) so the hook runs in about 60 ms with no network requests on a pinned version.

**Keeping the check honest.** A `maddox-ignore` comment hides a value from Maddox, and a coding agent that has been handed raw values (a designer's spec, say) will sometimes add one to get a clean result. With `"ignoreComments": "flag"` in `maddox.config.json`, the hook reports an ignore comment that an edit *adds*, together with the values it hides, even when nothing else is wrong; with `--insist` it blocks until the agent deals with it. Exceptions the user wants stay allowed. The point is that they are visible, not that they are forbidden. The default is `"allow"`.

#### Speed

Measured on an Apple M1 Pro with Node 24, 40 runs each after warm-up, using the local install (`node_modules/.bin/maddox`). Bare Node startup is about 35 ms of every figure.

| Command | Median | p95 |
|---|---|---|
| `maddox check <file>` | 53 ms | 55 ms |
| `hook claude-code`, an Edit | 57 to 61 ms | 60 to 64 ms |
| `hook claude-code`, a Write over a committed file that has drift | 147 to 166 ms | 151 to 175 ms |
| `hook pre-commit`, one staged file | 431 ms | 440 ms |

A Write over a committed file asks git for the committed version, and the pre-commit hook does that for every staged file, which is where their extra time goes. Running a hook through `npx` adds npx's own startup (about 0.4 to 0.5 seconds when `maddox-engine` is installed locally, or about 1.3 seconds plus an npm registry request when using `npx -y` without a local install). If you wired the hook with an earlier version of `maddox init`, install `maddox-engine` locally and run `npx maddox-engine init` again: it prints what to change. Reproduce the table with `npm run build && node scripts/bench.mjs`.

#### Git pre-commit

Checks staged files against `maddox.config.json` and exits `1` when a commit adds new drift over `HEAD` (pass `--all` to fail on any existing drift in staged files). In `.git/hooks/pre-commit` (`chmod +x .git/hooks/pre-commit`):

```bash
#!/bin/sh
./node_modules/.bin/maddox hook pre-commit
```

Without an installed copy, use `npx -y maddox-engine@<version> hook pre-commit` with an exact version, so a new release never runs on your commits until you choose it.

`maddox init` offers to install this hook for you (see below). It only writes a hook where that is safe: a normal repository, no `core.hooksPath` (Husky and similar), and no hook of your own it could break. Otherwise it tells you the one line to add. Pass `--no-pre-commit` to skip it.

#### One-command setup (`maddox init`)

Install `maddox-engine` as a dev dependency, then run `maddox init` in your project root to detect your `@theme` or `:root` CSS file, write `maddox.config.json`, wire the fast local Claude Code `PostToolUse` hook (`.claude/settings.local.json` or `.claude/settings.json`), add the [Maddox MCP server](#mcp-server-claude-code-cursor-codex-windsurf-antigravity) for the tools your project uses, and append a short design-token rules snippet to the files those tools read (`CLAUDE.md`, `AGENTS.md` or `.cursor/rules/maddox.mdc`; choose one with `--rules`):

```bash
npm install -D maddox-engine          # recommended first: your lockfile fixes the version
npx maddox-engine init --dry-run      # preview exact changes first
npx maddox-engine init                # interactive setup (never overwrites existing entries)
```

On a new Tailwind v4 project it turns on strict checking (`"tailwindDefaults": "flag"`), which also reports [Tailwind default colours](#tailwind-default-colours) your theme doesn't define and sizes off Tailwind's scale. The agent hook then reports new ones and the pre-commit hook blocks them. Pass `--tailwind-defaults ignore`, or change the config, if you use those on purpose. A config you already have is never changed.

**Refreshing the rules.** `init` never rewrites a Maddox block that already exists in your `CLAUDE.md`, `AGENTS.md` or Cursor rule, so a project set up with an older release keeps the older wording. To pick up the current wording, delete the block that starts at `<!-- maddox-rules -->` and run `npx maddox-engine init` again. An older `.cursor/rules/maddox.mdc` also lacks the `alwaysApply: true` setting, so Cursor only used it when you named it in the chat; `init` prints the lines to add.

If `maddox-engine` is not installed locally, `maddox init` skips wiring the Claude Code hook so it never leaves a slow `npx -y` command running on every edit.

**Workspaces.** Run `init` in the app's own folder. npm puts the binary in the repository root and pnpm keeps it in the app, so `init` looks in both and only writes a path that exists. If `maddox-engine` is in `package.json` but not installed yet, it asks you to install first.

In a git repository it also offers the [git pre-commit hook](#git-pre-commit): it creates `.git/hooks/pre-commit`, or adds a marked block to a shell hook you already have, and running `init` again changes nothing. It leaves your hooks alone when `core.hooksPath` is set (Husky and similar), in a git worktree, or when the repository root is above the project folder, and prints the one line to add instead. Without an installed copy the hook runs `npx` with the exact version of Maddox that ran `init`, which is slower on each commit, and it switches to an installed copy as soon as there is one. Running `init` again refreshes that version inside the marked block and nothing else; `--dry-run` shows the old and new line. A hook line you added yourself is never changed: `init` tells you when it is unpinned or older. `--no-pre-commit` skips it.

#### MCP server (Claude Code, Cursor, Codex, Windsurf, Antigravity)

`maddox mcp` runs a local stdio MCP server so any MCP-capable coding agent can look up your real design tokens before writing styles and verify files afterward. It never writes your source files.

Each tool reads MCP servers from its own file. `maddox init` always writes `.mcp.json`, and writes the others when the project already uses that tool. To add one yourself, name it: `npx maddox-engine init --tools cursor,codex`.

| Tool | MCP file in the project | Set up when `init` finds | Rules file it reads |
|---|---|---|---|
| Claude Code | `.mcp.json` | always | `CLAUDE.md`, or `AGENTS.md` when there is no `CLAUDE.md` |
| Cursor | `.cursor/mcp.json` | `.cursor/` or `.cursorrules` | `AGENTS.md`, `.cursor/rules/*.mdc` |
| Codex | `.codex/config.toml` | `.codex/` | `AGENTS.md` |
| Windsurf, now Devin Desktop | `.devin/mcp_config.json` | `.devin/`, `.windsurf/` or `.windsurfrules` | `AGENTS.md`, `CLAUDE.md` |
| Antigravity | `.agents/mcp_config.json` | `.agents/mcp_config.json`, `.agents/rules/` or `.agent/` | `AGENTS.md` |

The entry is the same in every JSON file:

```json
{
  "mcpServers": {
    "maddox": {
      "command": "npx",
      "args": ["-c", "maddox mcp || npx --call= -y maddox-engine@<version> mcp"]
    }
  }
}
```

Codex uses TOML:

```toml
[mcp_servers.maddox]
command = "npx"
args = ["-c", "maddox mcp || npx --call= -y maddox-engine@<version> mcp"]
```

- **Installed copy:** the entry runs the copy installed in your project, whatever its version, so it keeps working when you update Maddox and needs no network.
- **No installed copy:** it downloads the exact version that ran `init`, and nothing newer.
- **Folder:** tools start the server from the folder you opened, which can be a subfolder. `npx` finds the installed copy from there, also in npm and pnpm workspaces. A path such as `./node_modules/.bin/maddox` does not work from a subfolder.
- **Trust:** Codex, Grok Build and Antigravity only start servers from a project you have marked as trusted. Claude Code asks you to approve the server.
- **Your own entries:** an entry you already have is never changed. If it is unpinned, uses a relative path, or names an older version or one you don't have installed, `init` prints what to change. It also leaves alone a file it can't edit safely, such as JSON with comments or a settings folder that links outside the project, and prints the text to add.
- **Which folder to open:** `init` writes in the folder you run it in. If you open the repository root instead of the app in your editor, most of these tools won't see the app's files.
- **Tried for real:** Claude Code, Codex and Grok Build (Cursor's command line), on macOS.
- **Not tried yet:** the Cursor editor, Devin Desktop and Antigravity. Their setup follows each tool's documentation, checked on 28 December 2026. Windows has not been tried with any tool.

Tools exposed (100% local, zero network calls once Maddox is installed; the first five are read-only):
- `get_design_tokens` — lists project color, font-size, spacing, and motion tokens from `maddox.config.json`.
- `find_token` — checks a raw value (e.g. `#e05244` or `19px`) and returns the exact match or nearest token and fix.
- `check_code` — checks a single file (or proposed file content) for drift before writing.
- `scan_project` — scans the project (or specific paths) and returns the local health score, counts, and top findings.
- `list_visual_edits` — lists the edits queued from the [Lens overlay](#lens-edit-in-the-browser-fix-with-your-agent), each with a live status read from your source (read-only).
- `resolve_visual_edit` — clears one queued edit by id once the source uses its token. The only thing it writes is `.maddox/lens-edits.json`, never your source.

#### Lens: edit in the browser, fix with your agent

The [Lens playground](https://www.maddoxengine.com/lens) shows the idea on a demo site. `maddox lens` does it on your own dev site: pick an element, see its colour, font size and padding against your tokens, and its radius against your radius tokens, snap an off-token value to the nearest token, or pin a note. The scan itself does not check radius. Each one is queued in `.maddox/lens-edits.json`, and your coding agent reads the queue with `list_visual_edits`, makes the change in the source, and calls `resolve_visual_edit`.

```bash
npx maddox-engine lens --origin http://localhost:3000 --token <16+ characters of your choice>
```

Then add the script tag it prints to your **development** pages only, for example in Next.js:

```tsx
{process.env.NODE_ENV === "development" && (
  <Script src="http://127.0.0.1:4317/overlay.js?token=<your token>" strategy="afterInteractive" />
)}
```

Click **Lens** (bottom right), then an element. Without `--token`, a new token is generated on every run, so the tag changes each time.

What it does and does not do:
- **It never writes your source files.** It writes one file, `.maddox/lens-edits.json` (add `.maddox/` to your `.gitignore`). Your agent makes the code change.
- **It stays on your machine.** The server listens on `127.0.0.1` only, makes no network calls, answers only the origins you pass with `--origin`, needs the token on every request and rejects requests with an unexpected `Host` header.
- **Where an edit points is a search, not proof.** A browser cannot know which line produced an element, so Maddox searches your source for the element's classes and the value, and records the best match with how it was found (`matched by classes` or `matched by value only, check it`). If it cannot find the value, it says so and records nothing. Values that come from a stylesheet or a build step (CSS-in-JS, generated class names) may not be found.
- **Status is a check of the text near the recorded line.** `pending` means the old value is still there, `applied` means it is gone and the token is used, `unverifiable` means Maddox could not tell. It is not a build.

Requires Node 20 or later.

### What counts as a finding

Maddox reads your tokens from every `@theme` block (including `@theme inline`) and resolves `var()` references from `:root`, so the shadcn pattern (`--color-background: var(--background)`) works. Projects that keep their palette in plain `:root` variables are read too: when there's no `@theme` block, or the `@theme` block defines no colours or sizes (fonts only, for example), the `:root` variables are the tokens. Token values can be hex, `rgb()`, `hsl()`, bare HSL triplets (`222.2 47.4% 11.2%`, common in Tailwind v3 / shadcn `:root` blocks), or `oklch()`. Dark-mode overrides are not read. If no usable tokens are found it exits with an error instead of scoring everything as drift.

With no `@theme` block at all (plain CSS or a Tailwind v3 style setup), the `:root` variables are used as the tokens.

Comments and token definitions (a custom property declaration such as `--color-brand: #123456;`) are not usages. By default, a kind of value is only compared when your theme has tokens to compare it with, so a project whose theme has no sizes gets no font-size or spacing findings. With [strict checking](#tailwind-default-colours), which `maddox init` turns on for new Tailwind v4 projects, those sizes are compared against Tailwind's own scales instead, so they are reported. Font sizes are compared against font-size tokens (`--text-*` or a name containing `font-size`) when the theme has any, and otherwise against non-excluded length tokens (skipping `--radius*`, `--spacing*`, and similar layout namespaces).

What Maddox reads from `.ts`, `.tsx`, `.js`, `.jsx` and `.css` files (a `tailwind.config.*` defines tokens, so it is skipped):

- **Colors:** hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) and `rgb()`/`rgba()`/`hsl()`/`hsla()`/`oklch()` with literal values, in CSS, JS strings and Tailwind arbitrary classes (`bg-[#123456]`, `shadow-[0_0_0_1px_#123456]`). Token references such as `hsl(var(--primary))` and fully transparent values are not usages.
- **Font sizes:** CSS `font-size:`, JSX `fontSize: "15px"` or `fontSize: 15` (a number is px, as in React), and Tailwind `text-[15px]`.
- **Spacing:** `padding`, `margin` and `gap` (every side, CSS or camelCase) in CSS and style objects, and Tailwind `p-[13px]`, `mt-[1.5rem]`, `gap-x-[6px]`, `space-y-[..]`. Spacing is compared against named spacing tokens (`--spacing-4`, `--space-md`, `--gap-sm`); Tailwind v4's bare `--spacing` base is a multiplier, not a step, so it is not used. With strict checking, a theme without spacing tokens is compared against Tailwind's scale, and classes between its steps (`p-4.5`) are read too.
- **Motion:** duration, delay, stagger, ease and spring values.

For intentional values such as a chart palette or a set of theme presets, opt out in the source with a comment:

```ts
// maddox-ignore-next-line
const accent = "#eb6834";

const palette = [
  // maddox-ignore-start
  "#2a78d6",
  "#eb6834",
  // maddox-ignore-end
];

const brand = "#123456"; // maddox-ignore
```

### Tailwind default colours

Tailwind ships a palette of its own (`red-500`, `zinc-700`, `white`). If your design system defines its own colours, a class such as `bg-red-500` or `text-white` quietly steps outside it, and by default Maddox does not report that: many projects use Tailwind's palette on purpose, and counting it would change their score.

`maddox init` turns it on for new Tailwind v4 projects. To turn it on yourself, use `"tailwindDefaults": "flag"` in `maddox.config.json`, `--tailwind-defaults flag`, or the Action's `tailwind-defaults: flag`. Then, for every colour utility (`bg-`, `text-`, `border-`, `ring-`, `fill-`, `stroke-`, gradient stops and the rest, with any variants and opacity, in source and `@apply`) and every compiled `var(--color-red-500)` on a scanned page:

- If your theme defines that name, it is a **match**, whatever value you gave it. `bg-gray-950` is on system when your theme defines `--color-gray-950`, even though Tailwind has its own `gray-950`.
- If it does not, it is reported with `origin: "tailwind-default"`: **near-miss** when one of your colours is close (with a suggested class that keeps variants and opacity, e.g. `hover:bg-red-500/70` to `hover:bg-danger/70`), otherwise **unrecognized**. It is never a match, even if one of your tokens has the same value: the class still names a Tailwind default. Naming the colour in your `@theme` block, or switching to your own token, resolves it.
- A default with a hue is only matched to a theme colour of a similar hue, so a pale red is never suggested as a near-white grey. Plain `black` and `white` are never auto-fixed, because the nearest themed colour may change in dark mode.

With the default `ignore`, nothing about your report changes, and Maddox prints a note on stderr (and in the pull request comment) when it left some out, so you know the option exists.

**Spacing and font sizes.** With `flag`, a theme that declares no type steps (`--text-*`) is judged against Tailwind's default type scale, and a theme that declares no spacing steps (`--spacing-<step>`) against its default spacing scale, so an arbitrary `text-[12.5px]` or `px-[18px]` is reported instead of passing unseen. A theme that declares its own steps keeps them, and Tailwind's are not added. A spacing class between Tailwind's named steps (`p-4.5`, `gap-13`), which v4 accepts, is reported too, with the nearest class as the fix (`p-4`); a theme that changes the `--spacing` base is left alone. For a default spacing step the suggested value is `calc(var(--spacing)*4)`, because Tailwind v4 has one `--spacing` and builds the steps from it.

Limits: this reads the palette from Tailwind v4's default theme and your `@theme` CSS. A Tailwind v3 `tailwind.config.js` palette is not read, so use `ignore` there. A theme with no colour token that has a literal value gives Maddox nothing to compare colours with, so no colours are reported. A theme with neither a usable colour nor a size token makes Maddox stop with "No usable design tokens found" and exit code `2`, even with strict checking. Classes built at runtime (`bg-${color}-500`) cannot be seen. Mark a deliberate use with `maddox-ignore`, as for any value.

**What a clean result does not cover.** With `ignore`, a theme without type or spacing steps gives Maddox nothing to judge sizes against. The report, `check`, `check_code` and the pull request comment say how many font sizes and spacing values were not checked. They also say how many off-system values `maddox-ignore` comments hide, and the pre-commit hook names the ones a commit adds, without blocking it.

**New size tokens that only copy a raw value.** Handed a spec with raw sizes, an agent can get a clean check by adding `--spacing-card-11: 11px` to the theme and using that. With `flag`, the Claude Code hook and the `check_code` tool say when the theme file has gained a size or spacing token since the last commit that sits within 2px of a step you already had, and name that step. Any name that says spacing or type counts (`--card-padding`, `--plan-font-title`), in `@theme` or `:root`. It is a note, not a finding: it does not change your score or fail a build. With `--insist` the hook blocks once so the agent deals with it. New colours, and sizes with no close step, are not reported.

### Maddox Cloud (optional)

Local scans, `--apply-fixes` and the GitHub Action's PR comments are free, open source and unlimited. To keep scan history and trends, and (on Team and Scale) see exactly which drifts each pull request adds or fixes compared with your main branch, connect to [Maddox Cloud](https://www.maddoxengine.com) with an API key:

```bash
export MADDOX_API_KEY=<your-key>
npx maddox-engine ./src ./src/app/globals.css
```

An upload problem never changes the scan result or its exit code. If your monthly limit is reached or the upload fails, the CLI prints a message and carries on, so `--fail-below` still decides whether the build passes. Without a key, nothing is sent over the network. The free plan includes 1 project, 5 uploaded scans a month and 30 days of history; Team includes 5 projects and 12 months, Scale is unlimited. See [pricing](https://www.maddoxengine.com/pricing). If an upload is over a plan limit, the CLI prints the reason and carries on. `MADDOX_API_URL` overrides the endpoint.

#### Central rules (Scale)

On Scale, the workspace owner sets CI rules once in the dashboard, and every scan run with the workspace's API key applies them:

- **Minimum health score:** fails the build below it, as `--fail-below` does. A `--fail-below` flag passed on the command line takes precedence.
- **Fail on new drift:** fails a pull request that adds drift compared with your main branch. Pushes to main are never failed by this rule, and it is skipped (with a message) when there is no earlier main-branch scan to compare with.
- **Approved exceptions:** values such as an intentional campaign colour are left out of the report, the score, `--apply-fixes` and the upload.

If the rules can't be loaded, the scan carries on with your local flags and says so.

Exit codes: `0` passed, `1` drift failed `--fail-below` or a central rule, `2` the scan could not run (bad arguments, no usable tokens, an error).

### Example

```bash
npx maddox-engine ./src ./src/app/globals.css --project my-app --fail-below 80
```

### State contract

An optional JSON file mapping a component-name pattern to the state names that component kind must cover:

```json
{
  "Button": ["disabled", "loading"],
  "*Input": ["error", "disabled"]
}
```

Ground truth is explicit — nothing is inferred about which states a component "should" have.

### Tokens Studio ground truth

If your tokens live in Figma via the Tokens Studio plugin rather than (or alongside) a Tailwind `@theme` block, export them to JSON and point `--tokens-studio` at the file. A single-set export (the whole file is one token tree) and a multi-set export (top-level keys are set names, e.g. `global`, `dark`) are both supported — for a multi-set export, every set is merged, later sets overriding earlier ones by path. `{alias}` references are resolved automatically. Only token types that resolve to a single comparable value (`color`, `spacing`, `sizing`, `fontSizes`, `borderRadius`, `dimension`) are used — composite types like `typography` or `boxShadow` describe a bundle of properties, not one value to diff against, and are skipped rather than misclassified.

### Figma Variables ground truth

If your tokens live in native Figma Variables rather than Tokens Studio, `--figma-file <file-key>` pulls them directly from Figma's Variables REST API. **This requires an Enterprise Figma plan** — the endpoint returns a 403 for any other plan, regardless of the token's own permissions. Get the file key from the file's URL (`figma.com/design/:file_key/...`).

```bash
export MADDOX_FIGMA_TOKEN=figd_...   # a personal access token with file_variables:read scope
npx maddox-engine ./src ./src/app/globals.css --figma-file abc123XYZ
```

The token is read from `MADDOX_FIGMA_TOKEN` (a personal access token, sent via the `X-Figma-Token` header) or `MADDOX_FIGMA_OAUTH_TOKEN` (an OAuth2 access token, sent via `Authorization: Bearer`) — never pass it as a CLI flag, which would leak it into shell history and process listings.

Only `COLOR` and `FLOAT`-typed variables are used, resolved to each variable's default mode, following alias references to their underlying value. `FLOAT` variables have no unit in Figma's API — treated as pixels, matching Figma's own UI default for spacing/sizing/radius scales; a variable actually meant as a unitless multiplier will resolve wrong. `STRING`/`BOOLEAN` variables are skipped, same policy as Tokens Studio's composite types. When more than one ground-truth source is given, Figma Variables take precedence over Tokens Studio, which takes precedence over `@theme` CSS — Figma sits earliest in a real design-to-code pipeline, so a later step is more likely to be the stale one.

### Scanning a live page

```bash
npx maddox-engine - ./src/app/globals.css --url https://example.com --format text
```

`--url` fetches the page's rendered HTML plus every same-origin `<link rel="stylesheet">` it links to, and runs the same color/font-size/spacing/motion extraction against what's actually shipped — not what's in the repo at scan time. This is the difference between a source-linter and a production check: a stale CDN cache, a build step that silently drops a token, or a config typo can all make the deployed page diverge from what the source says, and only a live-URL scan catches that.

Two things don't carry over to `--url` mode:

- **Motion** — durations/eases only ever appear in rendered HTML/CSS as static literals if a component hardcodes them there, which real motion libraries don't do (they animate via the JS runtime). Motion findings are dropped from every `--url` scan rather than surfaced as noise from unrelated CSS.
- **Component states** — state-completeness is a "is this identifier referenced in this file's source" check; a fetched, already-rendered page has no source to check. `--states` is accepted but has no effect in `--url` mode.

Third-party stylesheets (a different origin than the page itself, e.g. a font CDN) are never fetched — only same-origin CSS, so findings only ever point at code the project actually owns.

### Suggested fixes

A `near-miss` finding with a safe replacement gets a `suggestion`, the concrete text to use instead:

- **A token from your theme:** `var(--token-name)`.
- **A step on Tailwind's default spacing scale** (strict checking): `calc(var(--spacing)*4)`, or `1px` for the `px` step.
- **A Tailwind class** (strict checking): another class, such as `p-4` for `p-4.5` or `bg-danger` for `bg-red-500`.
- **A motion token:** `motionTokens.path.to.value`.

By default it's advisory text for you to apply yourself; pass `--apply-fixes` to write it back into the file. An `unrecognized` value with no close match, and a `missing`-state finding, never get a suggestion — there's no safe mechanical fix for either.

An `unrecognized` value only reports a `nearestToken` while a token is plausibly what you meant (within about 40 RGB for a colour, 4px for a length, 0.25s for a duration). Beyond that no token is named, and the text output says `no token within matching distance`, so a near-black is never pointed at a red token.

### Suggested new tokens

```bash
npx maddox-engine ./src ./src/app/globals.css --suggest-tokens
```

Lists colours your code uses again and again that your theme doesn't name (5 or more uses by default; change it with `--min-uses 3`), most used first, as a ready-to-paste `@theme` block with the score you'd get by adding them. That covers values with no close token, translucent overlays, and deliberate shades a fix can't safely replace, such as two stops of a gradient. Each gets a readable name from what it's used for, its hue and its lightness (`#0b3b33` used as a background → `--color-bg-teal-900`, `rgba(255,255,255,0.06)` → `--color-white-a6`). The role prefix means a suggestion never reuses one of Tailwind's built-in palette names (`--color-teal-900`), which would recolour existing classes; names never clash with your existing tokens, and they're a starting point to rename. Maddox never edits your theme: adding a token is a design decision. With `--format json`, the suggestions are under `suggestedTokens`.

### Applying fixes automatically

```bash
npx maddox-engine ./src ./src/app/globals.css --apply-fixes
```

`--apply-fixes` writes every `color`/`font-size`/`spacing` near-miss suggestion straight into the source file it was found in, replacing that exact value or class, at its exact position on the line, with the [suggested fix](#suggested-fixes): `var(--token-name)`, `calc(var(--spacing)*4)` or a class such as `p-4`. The replacement is written to stay valid where it lands:

- Inside a Tailwind arbitrary value, it carries a type hint: `bg-[#123457]` becomes `bg-[color:var(--color-brand)]` and `text-[15px]` becomes `text-[length:var(--text-base)]`, so Tailwind never reads a size as a color.
- A JS number becomes a string: `fontSize: 15` becomes `fontSize: "var(--text-base)"`.
- Two equal values on one line are fixed separately, so `fontSize: "15px", padding: "15px"` gets a font-size token and a spacing token.

It's scoped deliberately narrow:

- **A Tailwind class only ever becomes the same class with another name.** The utility, variants and opacity stay: `hover:bg-red-500/70` becomes `hover:bg-danger/70`, never a bare `var()`. Versions 0.14.0 to 0.15.5 broke this rule with strict checking on. If you used `--apply-fixes` with one of them, search your class lists for a bare `var(--color-` and undo it with git.
- **A value or class that already matches your theme is never changed,** including a raw value that equals a token.
- **Translucent colors are never applied.** `rgba(…, 0.5)` or `#12345680` would lose its transparency as a plain token, so it stays advisory-only.
- **Opaque and translucent colors are never matched to each other.** `#ffffff` is not `rgba(255, 255, 255, 0.06)`, however close the channels are.
- **A token is suggested only where its name fits.** A background isn't pointed at a token named for text (`--color-text-*`, `--color-ink`), and so on for text and borders. Names that say nothing about their use (`--color-brand`, `--color-hw-body`) fit anywhere.
- **Some fixes are held, not applied, and listed with the reason:** values inside Framer Motion animation props or GSAP tweens (they can't animate `var()`), fixes that would make neighbouring stops of a gradient the same token (flattening a deliberate shade-to-shade gradient), and anything in an email or HTML template (email clients don't support CSS variables).
- **Token references are already correct** and are never listed as fixes.

- **Motion suggestions are never applied.** `motionTokens.path.to.value` assumes an import named `motionTokens` exists in that file's scope — there's no way to verify that per-file, and applying it blind could silently break the build. Motion findings always stay advisory-only.
- **State findings never had a suggestion to apply.**
- If a finding's position no longer holds its reported value (the file changed since the scan ran), it's skipped rather than guessed at.
- Not available with `--url` — a fetched page has no local file to write to.

This is a real edit to your working tree, not a dry run — review the diff (`git diff`) before committing, same as you would any other automated change.

### Health score

`match` counts fully, `near-miss` counts half (it drifted, but is still recognizably close to a real token), `unrecognized` and a missing required state count for nothing. A scan with zero checks scores 100.

Using a token by name counts as a match: `var(--color-paper)`, including inside Tailwind brackets such as `text-[length:var(--text-sm)]`. References to variables that aren't design tokens (Tailwind's own `--tw-*`, for example) aren't counted either way, and a variable defined from another (`--surface: var(--color-paper)`) is a definition, not a use. So replacing drifted values with their tokens, by hand or with `--apply-fixes`, raises the score.

## Programmatic use: route mapping

The CLI's own text/markdown/JSON output stays a flat file:line list — the right shape for a PR comment or a CI log. If you're building your own dashboard or report on top of this package, `fileToRoute(file)` and `groupByRoute(findings)` are also exported for grouping findings by the actual Next.js App Router route a file belongs to, rather than its raw path:

```ts
import { audit, loadGroundTruth, fileToRoute, groupByRoute } from "maddox-engine";

const groundTruth = loadGroundTruth("./src/app/globals.css", {});
const { findings } = await audit("./src", groundTruth);

fileToRoute("app/dashboard/page.tsx"); // "/dashboard"
fileToRoute("app/(auth)/login/page.tsx"); // "/login" — route groups are invisible in the real URL
fileToRoute("app/work/[id]/page.tsx"); // "/work/[id]" — dynamic segments kept as Next.js represents them
fileToRoute("components/Button.tsx"); // "Shared (non-route files)"

groupByRoute(findings); // [{ route, findings }, ...], real routes first, shared bucket last
```

Only `page.*`/`layout.*` files directly under an `app/` (or `src/app/`) directory get a real route — this deliberately does not trace the import graph to attribute a shared component to the page(s) that render it, since a component used by five different pages has no single "real" route, and guessing one would misattribute drift. Everything else lands in a `"Shared (non-route files)"` bucket instead. A layout keeps its route group in its own label (`/(auth) (layout)`) even though a page at the same URL doesn't, since two different layouts can legitimately wrap the same URL from different subtrees.

### Using this from a React client component

`import ... from "maddox-engine"` pulls in everything, including `scan.ts`/`groundTruth.ts`/`tokensStudio.ts`/`applyFixes.ts` — all of which read the filesystem (`node:fs`, `node:path`). A bundler building a browser/client bundle (Next.js's `"use client"`, Vite, etc.) can't resolve those, and the build fails even if the client code never actually calls a Node-dependent function — a bundler loads a module's own top-level imports regardless of which export is used.

If you're grouping or diffing findings inside a client component (e.g. rendering `fileToRoute`/`groupByRoute` output, or re-running `diffUsages` against data already fetched server-side), import from the `/client` subpath instead — it only re-exports modules with zero `node:*` imports anywhere in their own graph:

```ts
import { fileToRoute, groupByRoute, diffUsages, healthScore } from "maddox-engine/client";
```

`audit`/`auditUrl`/`loadGroundTruth`/anything that reads a file or fetches a URL still needs the package root, and stays server-side (an API route, a server component, a build script) — `/client` only has the pure data-transformation half.

## Using in CI

This repo is also a GitHub Action — `omrdev1/maddox-cli` — that runs a scan, posts the markdown report as a PR comment (updating the same comment on later pushes rather than piling up new ones), and optionally fails the build via `fail-below`.

```yaml
name: Drift check
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  maddox:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: omrdev1/maddox-cli@v0
        with:
          target-dir: src
          theme-css: src/app/globals.css
          tailwind-defaults: flag # strict checking; the Action does not read maddox.config.json
          github-token: ${{ secrets.GITHUB_TOKEN }}
          fail-below: "80"
```

`pull-requests: write` lets the Action post its comment. Pull requests from forks always get a read-only token, so no comment is posted there; the scan still runs and `fail-below` still decides whether the check passes. The Action installs its own pinned dependencies from a lockfile and runs no install scripts.

### Comparing pull requests with main (Team and Scale)

With an `api-key`, each uploaded scan records its branch, commit and pull request. A pull request scan is then compared with the latest scan of its base branch, and the PR comment leads with what changed:

> **This PR adds 2 new drifts and fixes 1 compared with `main`**, followed by a table of the new ones.

Values are matched by file, kind and value, not line number, so moving code around is not reported as new drift. For this to work, run the Action on pushes to your main branch as well as on pull requests, so there is a baseline to compare with:

```yaml
on:
  pull_request:
  push:
    branches: [main]
```

Outside GitHub Actions, the CLI reads the branch and commit from the local git checkout. In other CI systems, set `MADDOX_BRANCH`, `MADDOX_BASE_BRANCH` and `MADDOX_COMMIT_SHA`.

Inputs:

- `target-dir` *(required unless `url` is set)* — directory to scan
- `theme-css` *(required)* — path to the CSS file containing the `@theme` block
- `motion-tokens` — path to a motion-tokens JSON file
- `states` — path to a state-contract JSON file. No effect when `url` is set.
- `tokens-studio` — path to a Tokens Studio / W3C Design Tokens JSON export
- `figma-file` / `figma-token` / `figma-token-type` — pull tokens from a Figma file's Variables; requires an Enterprise Figma plan. `figma-token` should be a secret (`${{ secrets.FIGMA_TOKEN }}`), never a literal value.
- `url` — a deployed page URL to scan instead of local source
- `github-token` *(required)* — for posting the PR comment, usually `${{ secrets.GITHUB_TOKEN }}`
- `tailwind-defaults` — `ignore` (default) or `flag`; see [Tailwind default colours](#tailwind-default-colours)
- `fail-below` — fail the build below this health score; omit for comment-only (unless your workspace has [central rules](#central-rules-scale)). If the scan can't run (for example, a wrong `theme-css` path), the check fails only when `fail-below` or `api-key` is set.
- `api-key` / `api-url` — optional, upload results to a [Maddox Engine](https://www.maddoxengine.com) dashboard account for scan history and drift trends across projects (a separate hosted product, not required to use the Action itself). When an upload succeeds, the PR comment links to the run on the dashboard. The PR comment is updated in place on every push, never duplicated.

`@v0` follows every compatible 0.x release, so you get fixes without editing your workflow. For fully reproducible runs, pin an exact release such as `@v0.9.0` or a commit SHA. `@main` is the development branch and can change at any time.

## License

[MIT](LICENSE), copyright Grafikui Ltd. Contributions are welcome under the same licence, see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, see [SECURITY.md](SECURITY.md).

"Maddox", "Maddox Engine" and the Maddox logo are trade marks of Grafikui Ltd and are not covered by the MIT License. The hosted service at maddoxengine.com has its own [Terms of Service](https://www.maddoxengine.com/terms) and [Privacy Policy](https://www.maddoxengine.com/privacy).
