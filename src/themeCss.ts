// Pure CSS parsing for ground-truth tokens: no Node built-ins, so it stays
// browser-safe like extract.ts. groundTruth.ts wraps it with the file read.

import { parseColor } from "./color.js";
import type { TokenMap } from "./types.js";

const ROOT_SELECTORS = new Set([":root", "html", ":host"]);
const WRAPPER_AT_RULES = ["@layer", "@supports"];
const MAX_REFERENCE_DEPTH = 10;
const LENGTH_RE = /^-?[\d.]+(px|rem|em)$/;
const VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,([^()]*))?\)/;
// A name that is not declared still matches, without its value, so a long one is passed over once.
const DECLARATION_RE = /(--[\w-]+)(?:\s*:\s*([^;]+);)?/g;

interface CssBlock {
  prelude: string;
  body: string;
}

/** Index of the quote that closes the string opened at `open`, or of the line end or character that breaks it off. */
function stringEnd(css: string, open: number): number {
  const body = css[open] === '"' ? /(?:[^"\\\n]+|\\.)*/y : /(?:[^'\\\n]+|\\.)*/y;
  body.lastIndex = open + 1;
  body.exec(css);
  return body.lastIndex;
}

function stripComments(css: string): string {
  // Strings are passed over, so the `/*` in `@source "../dist/*.js"` does not start a comment.
  const openers = /["']|\/\*/g;
  // Where an opener is known to have no close before this index: every later one of its kind up to there has none either.
  const unclosedUntil: Record<string, number> = { '"': 0, "'": 0, "/*": 0 };
  let kept = "";
  let from = 0;
  let m: RegExpExecArray | null;
  while ((m = openers.exec(css)) !== null) {
    const opener = m[0];
    if (m.index < unclosedUntil[opener]) continue;
    if (opener === "/*") {
      const close = css.indexOf("*/", openers.lastIndex);
      if (close === -1) {
        unclosedUntil[opener] = css.length;
        continue;
      }
      kept += css.slice(from, m.index);
      from = openers.lastIndex = close + 2;
    } else {
      const end = stringEnd(css, m.index);
      if (css[end] === opener) openers.lastIndex = end + 1;
      else unclosedUntil[opener] = end;
    }
  }
  return kept + css.slice(from);
}

// A rule's selector is the text after the last `;`, since statements such as
// `@import "tailwindcss";` sit directly in front of the next rule.
function lastStatement(text: string): string {
  return (text.split(";").pop() as string).trim();
}

// Top-level rules, descending into @layer/@supports wrappers (shadcn keeps its
// :root block inside @layer base). Other nested rules, e.g. @media, stay opaque.
function collectBlocks(css: string): CssBlock[] {
  const out: CssBlock[] = [];
  let cursor = 0;
  let wrappers = 0; // open @layer/@supports blocks around the current position
  let block: { prelude: string; start: number; depth: number } | undefined;
  for (const { 0: brace, index } of css.matchAll(/[{}]/g)) {
    if (block) {
      block.depth += brace === "{" ? 1 : -1;
      if (block.depth > 0) continue;
      out.push({ prelude: block.prelude, body: css.slice(block.start, index) });
      block = undefined;
      cursor = index + 1;
    } else if (brace === "{") {
      const prelude = lastStatement(css.slice(cursor, index));
      if (WRAPPER_AT_RULES.some((rule) => prelude.startsWith(rule))) {
        wrappers++;
        cursor = index + 1;
      } else block = { prelude, start: index + 1, depth: 1 };
    } else if (wrappers > 0) {
      wrappers--;
      cursor = index + 1;
    }
  }
  if (block) out.push({ prelude: block.prelude, body: css.slice(block.start) }); // never closed: runs to the end
  return out;
}

function readDeclarations(body: string): TokenMap {
  const declarations: TokenMap = {};
  for (const match of `${body};`.matchAll(DECLARATION_RE)) {
    if (match[2]) declarations[match[1]] = match[2].trim();
  }
  return declarations;
}

function isRootRule(prelude: string): boolean {
  return prelude.split(",").some((selector) => ROOT_SELECTORS.has(selector.trim()));
}

// Limits on resolving references, both far above what any real theme needs, so the time and memory it takes stay in line
// with the size of the file. A reference past either one is treated as unresolvable, like any other that has no value.
const MAX_CHAIN_LENGTH = 100;
// Characters read and written while replacing references, counted over the whole file.
const MIN_ALLOWANCE = 10_000_000;
const ALLOWANCE_PER_CHARACTER = 10;
const COST_PER_REFERENCE = 100;

interface Resolver {
  lookup: TokenMap;
  allowance: number;
}

function resolveReferences(value: string, resolver: Resolver, visiting: Set<string>): string | null {
  let result = value;
  for (let step = 0; ; step++) {
    const match = VAR_RE.exec(result);
    if (!match) return result;
    resolver.allowance -= COST_PER_REFERENCE + result.length;
    if (step === MAX_REFERENCE_DEPTH || resolver.allowance < 0) return null;
    const replacement = resolveVariable(match[1], match[2], resolver, visiting);
    if (replacement === null) return null;
    resolver.allowance -= replacement.length;
    if (resolver.allowance < 0) return null;
    result = result.slice(0, match.index) + replacement + result.slice(match.index + match[0].length);
  }
}

function resolveVariable(
  name: string,
  fallback: string | undefined,
  resolver: Resolver,
  visiting: Set<string>
): string | null {
  const target = resolver.lookup[name];
  if (target !== undefined && !visiting.has(name) && visiting.size < MAX_CHAIN_LENGTH) {
    visiting.add(name);
    const resolved = resolveReferences(target, resolver, visiting);
    visiting.delete(name);
    if (resolved !== null) return resolved;
  }
  return fallback === undefined ? null : resolveReferences(fallback.trim(), resolver, visiting);
}

/**
 * Parses Tailwind v4 theme tokens out of CSS text. Reads every `@theme`
 * block (including `inline`, `static` and friends) and resolves `var()`
 * references against `:root`, so the common shadcn pattern
 * (`--color-background: var(--background)` with the value in `:root`)
 * yields real values. With no @theme block at all, or one that defines no
 * colours or sizes, the `:root` variables are the tokens. Dark-mode
 * overrides are not read. A token whose
 * reference cannot be resolved is dropped rather than kept as text.
 */
export function parseThemeCss(css: string): TokenMap {
  const rootVars: TokenMap = {};
  const themeVars: TokenMap = {};
  let hasThemeBlock = false;
  for (const { prelude, body } of collectBlocks(stripComments(css))) {
    if (/^@theme\b/.test(prelude)) {
      hasThemeBlock = true;
      Object.assign(themeVars, readDeclarations(body));
    } else if (isRootRule(prelude)) {
      Object.assign(rootVars, readDeclarations(body));
    }
  }

  const resolver: Resolver = {
    lookup: { ...rootVars, ...themeVars },
    allowance: MIN_ALLOWANCE + ALLOWANCE_PER_CHARACTER * css.length,
  };
  const resolveAll = (declared: TokenMap): TokenMap => {
    const out: TokenMap = {};
    for (const [name, value] of Object.entries(declared)) {
      const resolved = resolveReferences(value, resolver, new Set([name]));
      if (resolved !== null) out[name] = resolved;
    }
    return out;
  };

  // Without any @theme block (plain CSS, Tailwind v3 style), the :root
  // variables are the design tokens themselves.
  if (!hasThemeBlock) return resolveAll(rootVars);

  // An @theme block that defines no colours or sizes (often fonts only) means
  // the palette lives in :root, so those variables count as tokens too.
  // Otherwise :root only resolves @theme references, so stray helper
  // variables never count as official values.
  const themeTokens = resolveAll(themeVars);
  if (hasComparableTokens(themeTokens)) return themeTokens;
  return { ...themeTokens, ...resolveAll(rootVars) };
}

/** Every custom property the file declares in `@theme` or `:root`, unresolved, whether or not it counts as a token. */
export function declaredProperties(css: string): TokenMap {
  const blocks = collectBlocks(stripComments(css)).filter(({ prelude }) => /^@theme\b/.test(prelude) || isRootRule(prelude));
  return Object.assign({}, ...blocks.map(({ body }) => readDeclarations(body)));
}

/** True when at least one token is a color or a length the diff engine can compare. */
export function hasComparableTokens(tokens: TokenMap): boolean {
  return Object.values(tokens).some((value) => parseColor(value) !== null || LENGTH_RE.test(value.trim()));
}
