import { parseAlpha, parseColor } from "./color.js";
import { roleConflicts } from "./tokenRoles.js";
import type { Finding } from "./types.js";

const LENGTH_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:px|rem|em)?$/i;
// What a value may become: a token, a step on Tailwind's spacing scale or its 1px step, with a type hint inside a
// Tailwind bracket or quotes for a JS number.
const VALUE_FIX_RE = /^"?(?:(?:color|length):)?(?:var\(--[^\s()"'`;]+\)|calc\(var\(--spacing\)\*[\d.]+\)|1px)"?$/;
// Variants, utility, name and opacity of a Tailwind class: `dark:hover:border-t-red-500/50`.
const CLASS_RE = /^((?:[\w-]+:)*)(border-[trblxyse]|ring-offset|gap-[xy]|space-[xy]|[a-z]+)-([\w.-]+?)(\/\d{1,3})?$/;
// Names that mean something else to the utility than a colour, so `text-base` or `bg-cover` would not be one.
const NOT_A_COLOUR_RE = /^(?:\d.*|[trblxyse]|none|auto|left|right|center|justify|start|end|top|bottom|cover|contain|fixed|local|scroll|clip|ellipsis|wrap|nowrap|balance|pretty|repeat|solid|dashed|dotted|double|wavy|hidden|collapse|separate|inset|inner|reverse)$/;
const SIZE_NAME_RE = /^(?:\d?xs|sm|base|md|lg|\d?xl)$/;

/**
 * Whether `to` may be written where `from` stands: a class only for the same class with another name, a value only for a
 * value. Everything Maddox suggests or writes passes through here, so no single rule can put a bare `var()` in a class list.
 */
export function isSafeReplacement(from: string, to: string): boolean {
  if (parseColor(from) !== null || LENGTH_RE.test(from)) return VALUE_FIX_RE.test(to);
  const [a, b] = [CLASS_RE.exec(from), CLASS_RE.exec(to)];
  return a !== null && b !== null && a[1] === b[1] && a[2] === b[2] && a[4] === b[4];
}

/**
 * Builds the suggested source replacement for a single Finding's raw
 * value, given the token/motion-path name diff.ts already matched it
 * against (`nearestToken`). Returns undefined when no safe mechanical
 * suggestion exists — either there's no nearestToken to point at, or the
 * finding kind isn't a value swap at all (state completeness).
 *
 * Deliberately conservative: this only ever proposes replacing the exact
 * literal Maddox found with a reference to the token it's closest to. It
 * never tries to rewrite surrounding code, infer intent for an
 * "unrecognized" value with no near match, or auto-apply anything — the
 * suggestion is text for a human (or a future codemod) to review, not an
 * automatic edit.
 */
export function suggestFix(finding: Finding): string | undefined {
  const suggestion = replacementFor(finding);
  if (suggestion === undefined || finding.kind === "motion") return suggestion;
  return isSafeReplacement(finding.rawValue, suggestion) ? suggestion : undefined;
}

function replacementFor(finding: Finding): string | undefined {
  if (!finding.nearestToken) return undefined;
  if (finding.severity !== "near-miss" && finding.severity !== "match") return undefined;
  if (finding.negated) return undefined;
  // Already a token reference: nothing to fix.
  if (finding.rawValue.startsWith("var(")) return undefined;
  // A background pointed at a text token (or similar) is advice, not a fix.
  if (roleConflicts(finding.role, finding.nearestToken)) return undefined;
  // A Tailwind palette class swaps its colour name for the token's, keeping variants and opacity:
  // `hover:bg-red-500/70` becomes `hover:bg-danger/70`. Only for utilities, never a compiled var().
  if (finding.origin === "tailwind-default") {
    // Plain black and white are usually meant as themselves (a backdrop, text on a photo). The nearest
    // themed colour may flip in dark mode, so it is named as a hint but never offered as a fix.
    if (finding.defaultToken === "--color-black" || finding.defaultToken === "--color-white") return undefined;
    const from = finding.defaultToken?.replace(/^--color-/, "");
    const to = finding.nearestToken.replace(/^--color-/, "");
    if (!from || !finding.nearestToken.startsWith("--color-") || NOT_A_COLOUR_RE.test(to)) return undefined;
    const [, name, opacity = ""] = /^(.*?)(\/\d{1,3})?$/.exec(finding.rawValue)!;
    if (!name.endsWith(`-${from}`) || (SIZE_NAME_RE.test(to) && /(?:text|shadow)-$/.test(name.slice(0, -from.length)))) return undefined;
    return `${name.slice(0, -from.length)}${to}${opacity}`;
  }

  // `p-4.5` becomes `p-4`: the class keeps its utility and takes the name of the step.
  if (finding.spacingClass) {
    return finding.nearestToken.startsWith("--spacing-")
      ? finding.rawValue.replace(/[\d.]+$/, finding.nearestToken.slice("--spacing-".length))
      : undefined;
  }

  switch (finding.kind) {
    case "color":
    case "font-size":
    case "spacing": {
      // A translucent color can't become a plain token without losing its
      // transparency, so it stays advisory: no suggestion.
      if (finding.kind === "color" && parseAlpha(finding.rawValue) < 1) return undefined;
      // nearestToken is a "--token-name" CSS custom property name — the
      // replacement is how that token is actually consumed in Tailwind
      // v4 / plain CSS: var(--token-name).
      // Tailwind v4 has one `--spacing` and builds steps from it, so a default step is `calc(var(--spacing)*N)`.
      const step = finding.impliedScale && finding.kind === "spacing" ? /^--spacing-(.+)$/.exec(finding.nearestToken)?.[1] : undefined;
      const reference = step === undefined ? `var(${finding.nearestToken})` : step === "px" ? "1px" : `calc(var(--spacing)*${step})`;
      if (finding.fixStyle === "tailwind") return `${finding.kind === "color" ? "color" : "length"}:${reference}`;
      if (finding.fixStyle === "js-number") return `"${reference}"`;
      return reference;
    }

    case "motion": {
      // nearestToken is a dotted motion-token path, e.g.
      // "transition.duration" — how it's actually referenced depends on
      // the project's own motion tokens object import, which Maddox has
      // no fixed name for, so this suggests the access path relative to
      // a generic `motionTokens` import rather than guessing a project's
      // real variable name.
      return `motionTokens.${finding.nearestToken}`;
    }

    case "state":
      // No mechanical value swap exists for a missing state — this needs
      // a human to add real handling.
      return undefined;

    default:
      return undefined;
  }
}

/**
 * Applies suggestFix to every finding in place, populating `.suggestion`
 * where a safe suggestion exists. Mutates and returns the same array —
 * matches diffUsages' existing per-finding transform style rather than
 * introducing a different pattern for one more derived field.
 */
export function attachSuggestions(findings: Finding[]): Finding[] {
  for (const finding of findings) {
    finding.suggestion = suggestFix(finding);
  }
  return findings;
}
