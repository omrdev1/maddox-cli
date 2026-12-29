import { parseAlpha } from "./color.js";
import { TAILWIND_DEFAULT_COLORS } from "./tailwindColors.js";
import type { FixStyle, ColorRole } from "./types.js";

// Browser-safe extraction — no Node built-ins (fs/path), so this module
// (and anything that only imports from it) can be bundled into a "use
// client" component without breaking a webpack/browser build. Keep it
// that way: this file must never gain a `node:` import. Filesystem
// walking (scanSource/scanFiles) lives in scan.ts instead, which does
// import Node built-ins and is meant only for server-side/CLI use.

export interface RawUsage {
  file: string;
  line: number;
  kind: "color" | "spacing" | "font-size" | "motion" | "token"; // "token": a var() reference, kind decided at diff time
  rawValue: string;
  // Set when the usage is a reference to a design token by name
  // (`var(--color-paper)`): scored as a match of that token's kind if the
  // name is a real token, ignored otherwise. Its `kind` is "token" until
  // diffUsages sets the real one from the token's value.
  tokenRef?: string;
  // True when the usage is a Tailwind palette utility (`bg-red-500`) rather than a var() reference or a
  // literal: `tokenRef` is then the theme variable the class reads (`--color-red-500`) and `rawValue` the class.
  paletteClass?: true;
  // Set for a spacing class between Tailwind's named steps (`p-4.5`): the step it names. `kind` is then "token".
  spacingStep?: number;
  // 1-based column and exact source text of the value (rawValue may be
  // normalized: lowercased hex, px for a bare JS number, seconds for ms).
  column?: number;
  literal?: string;
  fixStyle?: FixStyle;
  role?: ColorRole;
  inGradient?: boolean;
  // Only set for spring params (mass/stiffness/damping) — these share no
  // common numeric range (stiffness commonly ~50-500, mass ~0.5-5, damping
  // ~5-50), so pure numeric-proximity matching across all motion tokens
  // would produce a nonsensical "nearest" match. This tells diffMotion
  // which specific leaf pool to compare against, the same way isNumeric
  // already separates duration/delay/stagger from ease.
  leafHint?: "mass" | "stiffness" | "damping";
  // The value sits behind a minus inside its brackets (`ml-[-3px]`), where no token reference can replace it.
  negated?: true;
}

// A single scanned file's relative path + raw content — produced by
// scan.ts's filesystem walk, but the shape itself has no Node dependency
// so it lives here where anything (including a client component) can
// reference the type.
export interface ScannedFile {
  file: string; // relative to rootDir
  content: string;
}

// Not after `&` (HTML entities like `&#8217;`) or a letter/digit. `_` is
// allowed: Tailwind writes spaces as `_` (`shadow-[0_0_1px_#123]`).
const HEX_RE = /(?<![&A-Za-z0-9])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![A-Za-z0-9])/gi;
// Numeric arguments only: `hsl(var(--primary))` and Tailwind's compiled
// `rgb(0 0 0 / var(--tw-bg-opacity))` are token references, not literals.
const COLOR_FUNCTION_RE = /(?<![A-Za-z0-9-])(?:rgba?|hsla?|oklch)\(\s*[-+.\d][^()]*\)/gi;
const FONT_SIZE_RE = /font-size:\s*([\d.]+(?:px|rem|em))/gi;
// Digits can only be split one way here. `\d*\.?\d+` reads the same numbers, but tries every split of a long one.
const NUMBER = "(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
const LENGTH = `${NUMBER}(?:px|rem|em)`;
const JSX_FONT_SIZE_RE = new RegExp(
  `(?<![\\w-])fontSize\\s*:\\s*(?:(['"\`])(${LENGTH})\\1|(${NUMBER})(?=\\s*[,}\\n]))`,
  "g"
);
const TAILWIND_FONT_SIZE_RE = new RegExp(`(?<![\\w-])text-\\[(${LENGTH})\\]`, "g");
// padding/margin/gap and their sides, in CSS (`margin-top`) or JS (`marginTop`) case.
const SPACING_PROPERTY_RE =
  /(?<![\w-])(?:padding|margin|row-?gap|column-?gap|gap)(?:-?(?:top|right|bottom|left|inline|block|horizontal|vertical)(?:-?(?:start|end))?)?\s*:\s*([^;,{}\n]+)/gi;
// A length inside a property value; not after `-` (negatives can't take a token), `.`, `#` or a word.
const VALUE_LENGTH_RE = new RegExp(`(?<![\\w.#-])(${LENGTH})\\b`, "g");
const TAILWIND_SPACING_RE = new RegExp(
  `(?<![\\w-])-?(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy])-\\[(-?)(${LENGTH})\\]`,
  "g"
);
// Tailwind's named spacing steps, in units of `--spacing` (0.25rem). v4 also accepts anything between them (`p-4.5`, `gap-13`).
export const TAILWIND_SPACING_STEPS = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 64, 72, 80, 96];
const NAMED_SPACING_STEPS = new Set([0, ...TAILWIND_SPACING_STEPS]);
// Not after `/` (a URL path such as `/p-123`). A leading minus is left out of the match, so a fix keeps it.
const SPACING_CLASS_RE = /(?<![\w/.])(?<![\w/.-]-)(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy])-(\d{1,3}(?:\.\d{1,2})?)(?![\w./%-])/g;
const BARE_NUMBER_RE = new RegExp(`^${NUMBER}$`);
// `[stroke='#fff']` is an attribute selector matching what a library renders
// (shadcn's chart.tsx targets Recharts this way). Rewriting it to a token
// would stop the selector matching, so it is not a usage.
const BEFORE_ATTRIBUTE_VALUE_RE = /=\s*['"]?$/;
const AFTER_ATTRIBUTE_VALUE_RE = /^['"]?\s*\]/;

function isAttributeSelectorValue(content: string, index: number, length: number): boolean {
  return (
    BEFORE_ATTRIBUTE_VALUE_RE.test(content.slice(Math.max(0, index - 4), index)) &&
    AFTER_ATTRIBUTE_VALUE_RE.test(content.slice(index + length, index + length + 4))
  );
}
// A bare number is a px length only in JS/TS (React style objects), never in CSS.
const JS_FILE_RE = /\.[cm]?[jt]sx?$/i;
const MOTION_DURATION_RE = /duration:\s*([\d.]+)(ms|s)?/gi;
const MOTION_EASE_RE = /ease:\s*['"]([\w-]+)['"]/gi;
const MOTION_DELAY_RE = /delay:\s*([\d.]+)(ms|s)?/gi;
const MOTION_STAGGER_RE = /stagger:\s*([\d.]+)(ms|s)?/gi;
const MOTION_SPRING_RE = /\b(mass|stiffness|damping):\s*([\d.]+)/gi;

// Line starts for the text being extracted, built once: every usage needs its line and column, and
// re-scanning from the top for each one is quadratic on a large file, which minified bundles are.
let lineIndex: { content: string; starts: number[] } | undefined;

function lineStarts(content: string): number[] {
  if (lineIndex?.content === content) return lineIndex.starts;
  const starts = [0];
  for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) starts.push(i + 1);
  lineIndex = { content, starts };
  return starts;
}

/** 0-based number of the line holding `index`. */
function lineIndexAt(content: string, index: number): number {
  const starts = lineStarts(content);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lineNumberAt(content: string, index: number): number {
  return lineIndexAt(content, index) + 1;
}

function lineStartAt(content: string, index: number): number {
  return lineStarts(content)[lineIndexAt(content, index)];
}

// How far back on a line the role and gradient lookups read. A normal line is far shorter; a minified
// bundle is one huge line, and the property or gradient that matters is always just before the colour.
const LOOKBACK_CHARS = 4000;

function linePrefix(content: string, index: number): string {
  return content.slice(Math.max(lineStartAt(content, index), index - LOOKBACK_CHARS), index);
}

// A usage at an exact position. A literal that fills a whole `[...]` is a
// Tailwind arbitrary value and needs a type-hinted fix (see FixStyle).
function usageAt(
  file: string,
  content: string,
  index: number,
  kind: RawUsage["kind"],
  literal: string,
  rawValue: string,
  fixStyle?: FixStyle
): RawUsage {
  const wholeBracket = content[index - 1] === "[" && content[index + literal.length] === "]";
  const style = fixStyle ?? (wholeBracket ? "tailwind" : undefined);
  return {
    file,
    line: lineNumberAt(content, index),
    column: index - lineStartAt(content, index) + 1,
    literal,
    kind,
    rawValue,
    ...(style ? { fixStyle: style } : {}),
  };
}

function isZero(value: string): boolean {
  return parseFloat(value) === 0;
}

// The last property name before a colour on its line says what it's for:
// `background: linear-gradient(#111, ...)`, `bg-[#111]`, `color: #111`,
// `text-[#111]`, `borderColor: "#111"`. Shadows and others give no role.
const ROLE_KEYWORD_RE = /(background(?:-color|Color)?|\bbg-|\bfill\b|border(?:-(?:top|right|bottom|left))?(?:-color|Color)?|\bstroke\b|outline(?:-color|Color)?|\bcolor\b|\btext-)/gi;

const GRADIENT_CALL_RE = /(?:linear|radial|conic)-gradient\(/g;

/** True when the position sits inside an unclosed `*-gradient(` on its line. */
export function insideGradient(content: string, index: number): boolean {
  const prefix = linePrefix(content, index);
  let start = -1;
  for (const m of prefix.matchAll(GRADIENT_CALL_RE)) start = m.index;
  if (start === -1) return false;
  let depth = 0;
  for (const ch of prefix.slice(start)) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  return depth > 0;
}

export function colorRoleAt(content: string, index: number): ColorRole | undefined {
  const prefix = linePrefix(content, index);
  let last: string | undefined;
  for (const m of prefix.matchAll(ROLE_KEYWORD_RE)) last = m[1].toLowerCase();
  if (!last) return undefined;
  if (last.startsWith("background") || last === "bg-" || last === "fill") return "bg";
  if (last.startsWith("border") || last === "stroke" || last.startsWith("outline")) return "border";
  return "text";
}

// `#1042` and `#482` are valid hex, but in text they are order and issue numbers. A short all-digit value counts as a colour
// only right after something that takes one (`color:`, `border=`, `bg-[`). Plain greys (`#333`) are always colours.
const SHORT_DIGITS_RE = /^#(?!(\d)\1+$)\d{3,4}$/;
const TAKES_COLOR_RE = /(?:(?:colou?r|background|fill|stroke|border|outline|shadow|accent|gradient)[\w-]*["']?\s*[:=(]|-\[)[^;<>{}]*$/i;

function isNumberInText(content: string, index: number, value: string): boolean {
  return SHORT_DIGITS_RE.test(value) && !TAKES_COLOR_RE.test(linePrefix(content, index).slice(-120));
}

function collectColors(file: string, content: string, usages: RawUsage[]): void {
  for (const re of [HEX_RE, COLOR_FUNCTION_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (parseAlpha(m[0]) === 0) continue; // fully transparent: the `transparent` idiom
      if (isAttributeSelectorValue(content, m.index, m[0].length) || isNumberInText(content, m.index, m[0])) continue;
      const rawValue = m[0].startsWith("#") ? m[0].toLowerCase() : m[0];
      const role = colorRoleAt(content, m.index);
      usages.push({
        ...usageAt(file, content, m.index, "color", m[0], rawValue),
        ...(role ? { role } : {}),
        ...(insideGradient(content, m.index) ? { inGradient: true } : {}),
      });
    }
  }
}

function collectFontSizes(file: string, content: string, usages: RawUsage[]): void {
  let m: RegExpExecArray | null;
  for (const re of [FONT_SIZE_RE, TAILWIND_FONT_SIZE_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(content)) !== null) {
      const index = m.index + m[0].lastIndexOf(m[1]);
      usages.push(usageAt(file, content, index, "font-size", m[1], m[1]));
    }
  }
  JSX_FONT_SIZE_RE.lastIndex = 0;
  while ((m = JSX_FONT_SIZE_RE.exec(content)) !== null) {
    if (m[2]) {
      usages.push(usageAt(file, content, m.index + m[0].lastIndexOf(m[2]), "font-size", m[2], m[2]));
    } else if (JS_FILE_RE.test(file) && !isZero(m[3])) {
      const index = m.index + m[0].lastIndexOf(m[3]);
      usages.push(usageAt(file, content, index, "font-size", m[3], `${m[3]}px`, "js-number"));
    }
  }
}

function collectSpacing(file: string, content: string, usages: RawUsage[]): void {
  let m: RegExpExecArray | null;
  SPACING_PROPERTY_RE.lastIndex = 0;
  while ((m = SPACING_PROPERTY_RE.exec(content)) !== null) {
    const value = m[1];
    const valueStart = m.index + m[0].length - value.length;
    const trimmed = value.trim();
    if (BARE_NUMBER_RE.test(trimmed)) {
      if (JS_FILE_RE.test(file) && !isZero(trimmed)) {
        const index = valueStart + value.indexOf(trimmed);
        usages.push(usageAt(file, content, index, "spacing", trimmed, `${trimmed}px`, "js-number"));
      }
      continue;
    }
    VALUE_LENGTH_RE.lastIndex = 0;
    let length: RegExpExecArray | null;
    while ((length = VALUE_LENGTH_RE.exec(value)) !== null) {
      if (isZero(length[1])) continue;
      usages.push(usageAt(file, content, valueStart + length.index, "spacing", length[1], length[1]));
    }
  }
  TAILWIND_SPACING_RE.lastIndex = 0;
  while ((m = TAILWIND_SPACING_RE.exec(content)) !== null) {
    if (isZero(m[2])) continue;
    const index = m.index + m[0].lastIndexOf(m[2]);
    usages.push({ ...usageAt(file, content, index, "spacing", m[2], m[2]), ...(m[1] ? { negated: true as const } : {}) });
  }
}

// Only classes off the named steps are collected: whether they are drift is decided at diff time (tailwindDefaults).
function collectSpacingClasses(file: string, content: string, usages: RawUsage[]): void {
  for (const m of content.matchAll(SPACING_CLASS_RE)) {
    const step = Number(m[1]);
    if (NAMED_SPACING_STEPS.has(step)) continue;
    usages.push({ ...usageAt(file, content, m.index, "token", m[0], m[0]), spacingStep: step });
  }
}

// The next two also match text that turns out not to be a comment or a declaration, without their group, so it is
// passed over once. Failing instead would read the same text again from every later `/*` or `--` in it.
// Not after a path character: the `/*` in "src/**/*.ts" is a glob.
const BLOCK_COMMENT_RE = /(?<![\w*.@-])\/\*[\s\S]*?(\*\/|$)/g;
const LINE_COMMENT_RE = /(^|[^:'"\\])\/\/[^\n]*/gm;
const CUSTOM_PROPERTY_DECLARATION_RE = /--[\w-]+(\s*:[^;{}\n]*;?)?/g;
// A zero or one-millisecond duration is the "disable motion" idiom (reduced
// motion rules, `duration: 0`), not a motion decision to compare to a token.
const NO_OP_MOTION_SECONDS = 0.001;

const IGNORE_DIRECTIVE_RE = /maddox-ignore(-next-line|-start|-end)?\b/;

/**
 * Line numbers an author has opted out of with a comment directive:
 * `maddox-ignore` (this line), `maddox-ignore-next-line`, or a
 * `maddox-ignore-start` / `maddox-ignore-end` region (open to end of file if
 * never closed). For intentional values such as a chart palette or theme preset.
 */
export function findIgnoredLines(content: string): Set<number> {
  const ignored = new Set<number>();
  let inRegion = false;
  content.split("\n").forEach((text, index) => {
    const line = index + 1;
    const kind = IGNORE_DIRECTIVE_RE.exec(text)?.[1];
    if (inRegion) ignored.add(line);
    if (kind === "-start") {
      inRegion = true;
      ignored.add(line);
    } else if (kind === "-end") {
      inRegion = false;
    } else if (kind === "-next-line") {
      ignored.add(line + 1);
    } else if (IGNORE_DIRECTIVE_RE.test(text)) {
      ignored.add(line);
    }
  });
  return ignored;
}

// Blanking with spaces keeps every index and line number valid.
function blank(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

// Comments and custom-property declarations are not usages: the first is
// prose, the second is where a token's own value is defined.
function maskNonUsage(content: string): string {
  return content
    .replace(BLOCK_COMMENT_RE, (match, close: string) => (close ? blank(match) : match))
    .replace(LINE_COMMENT_RE, (match, lead: string) => lead + blank(match.slice(lead.length)))
    .replace(CUSTOM_PROPERTY_DECLARATION_RE, (match, declared?: string) => (declared ? blank(match) : match));
}

// Returns the value in seconds as a string, or null for a no-op or unreadable value.
function motionSeconds(raw: string, unit: string | undefined): string | null {
  const number = Number(raw);
  if (Number.isNaN(number)) return null;
  const inMilliseconds = unit?.toLowerCase() === "ms";
  const seconds = inMilliseconds ? number / 1000 : number;
  if (seconds <= NO_OP_MOTION_SECONDS) return null;
  return inMilliseconds ? String(seconds) : raw;
}

function collectMotionTimings(file: string, content: string, re: RegExp, usages: RawUsage[]): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const rawValue = motionSeconds(m[1], m[2]);
    if (rawValue === null) continue;
    usages.push({ file, line: lineNumberAt(content, m.index), kind: "motion", rawValue });
  }
}

/**
 * Extracts raw color/font-size/spacing/motion literals from a single blob of
 * content. Used both by scan.ts's filesystem walk and by crawl.ts's
 * fetched-HTML/CSS path — the same extraction either way, source doesn't
 * matter.
 */
const TOKEN_REF_RE = /var\(\s*(--[\w-]+)/g;
// A custom property definition (`--surface: var(--paper)`) defines a token;
// it isn't a usage of one. It runs from its colon (the group) to the next `;`, brace or line end.
const DEFINITION_OR_END_RE = /--[\w-]+([^\S\n]*:)?|[;{}\n]/g;

function collectTokenRefs(file: string, content: string, usages: RawUsage[]): void {
  TOKEN_REF_RE.lastIndex = 0;
  DEFINITION_OR_END_RE.lastIndex = 0;
  let boundary = DEFINITION_OR_END_RE.exec(content);
  let inDefinition = false;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_REF_RE.exec(content)) !== null) {
    for (; boundary !== null && boundary.index < m.index; boundary = DEFINITION_OR_END_RE.exec(content)) {
      if (boundary[1]) inDefinition = true;
      else if (!boundary[0].startsWith("--")) inDefinition = false;
    }
    if (inDefinition) continue;
    const lineStart = lineStartAt(content, m.index);
    usages.push({
      file,
      line: lineNumberAt(content, m.index),
      column: m.index - lineStart + 1,
      kind: "token",
      rawValue: `var(${m[1]})`,
      tokenRef: m[1],
    });
  }
}

// Tailwind colour utilities that take a palette colour: `bg-red-500`, `hover:text-white`, `border-zinc-700/50`.
// Names come from Tailwind's own default theme; whether a name is "default" is decided at diff time, against
// the project's theme. `to-`/`from-`/`via-` are gradient stops.
const PALETTE_NAMES = [
  ...new Set(
    Object.keys(TAILWIND_DEFAULT_COLORS).map((token) => token.replace(/^--color-/, "").replace(/-\d+$/, ""))
  ),
].join("|");
// Variants (`hover:`, `dark:md:`) are found by looking back from the utility, not by a nested pattern in the
// regex: a `(?:[\\w-]+:)*` prefix backtracks quadratically on a long run of `a:a:a:`, and this runs over
// untrusted files and pages.
const PALETTE_CLASS_RE = new RegExp(
  `(?<![\\w-])(bg|text|border|border-[trblxyse]|ring|ring-offset|outline|decoration|accent|caret|fill|stroke|shadow|divide|placeholder|from|via|to)-(${PALETTE_NAMES})(?:-(\\d{2,3}))?(?:\\/(\\d{1,3}))?(?![\\w-])`,
  "g"
);
// Real class lists use at most a handful of stacked variants; the cap keeps the look-back cheap.
const MAX_VARIANTS = 6;
const VARIANT_CHAR = /[\w-]/;

/** Index where the variants in front of a utility starting at `start` begin (`start` itself when there are none). */
function variantsStart(content: string, start: number): number {
  let from = start;
  for (let n = 0; n < MAX_VARIANTS && content[from - 1] === ":"; n++) {
    let i = from - 1;
    while (i > 0 && VARIANT_CHAR.test(content[i - 1]) && from - i < 64) i--;
    if (i === from - 1) break; // a bare ":" with no variant name
    from = i;
  }
  return from;
}
const PALETTE_ROLE: Record<string, ColorRole | undefined> = {
  bg: "bg", from: "bg", via: "bg", to: "bg",
  text: "text", decoration: "text", placeholder: "text",
  border: "border", ring: "border", outline: "border", divide: "border",
};

function collectPaletteClasses(file: string, content: string, usages: RawUsage[]): void {
  PALETTE_CLASS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PALETTE_CLASS_RE.exec(content)) !== null) {
    const [utility, prefix, name, shade] = m;
    const tokenRef = `--color-${name}${shade ? `-${shade}` : ""}`;
    // Only real Tailwind palette entries: `bg-red` and `bg-white-500` are not.
    if (!(tokenRef in TAILWIND_DEFAULT_COLORS)) continue;
    const start = variantsStart(content, m.index);
    const literal = content.slice(start, m.index) + utility;
    const lineStart = lineStartAt(content, start);
    usages.push({
      file,
      line: lineNumberAt(content, start),
      column: start - lineStart + 1,
      kind: "token",
      rawValue: literal,
      literal,
      tokenRef,
      paletteClass: true,
      role: PALETTE_ROLE[prefix.replace(/^border-.*/, "border").replace(/^ring-offset$/, "ring")],
    });
  }
}

/** With `ignored`, the usages that ignore comments leave out, instead of the ones that count. */
export function extractFromContent(file: string, rawContent: string, ignored = false): RawUsage[] {
  const content = maskNonUsage(rawContent);
  const usages: RawUsage[] = [];

  collectColors(file, content, usages);
  collectFontSizes(file, content, usages);
  collectSpacing(file, content, usages);
  collectTokenRefs(file, content, usages);
  collectPaletteClasses(file, content, usages);
  collectSpacingClasses(file, content, usages);

  let m: RegExpExecArray | null;
  for (const re of [MOTION_DURATION_RE, MOTION_DELAY_RE, MOTION_STAGGER_RE]) {
    collectMotionTimings(file, content, re, usages);
  }

  MOTION_EASE_RE.lastIndex = 0;
  while ((m = MOTION_EASE_RE.exec(content)) !== null) {
    usages.push({
      file,
      line: lineNumberAt(content, m.index),
      kind: "motion",
      rawValue: m[1],
    });
  }

  MOTION_SPRING_RE.lastIndex = 0;
  while ((m = MOTION_SPRING_RE.exec(content)) !== null) {
    usages.push({
      file,
      line: lineNumberAt(content, m.index),
      kind: "motion",
      rawValue: m[2],
      leafHint: m[1].toLowerCase() as "mass" | "stiffness" | "damping",
    });
  }

  lineIndex = undefined;
  const ignoredLines = findIgnoredLines(rawContent);
  return usages.filter((usage) => ignoredLines.has(usage.line) === ignored);
}
