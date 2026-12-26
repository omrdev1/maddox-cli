import { parseAlpha, parseColor, type Rgb } from "./color.js";
import { roleConflicts } from "./tokenRoles.js";
import { TAILWIND_DEFAULT_COLORS } from "./tailwindColors.js";
import { TAILWIND_SPACING_STEPS, type RawUsage } from "./extract.js";
import type { Finding, GroundTruth } from "./types.js";

// A literal value found in source (not a var() reference), with its real kind.
type LiteralUsage = Omit<RawUsage, "kind" | "tokenRef"> & { kind: Exclude<RawUsage["kind"], "token"> };
const isLiteral = (usage: RawUsage): usage is RawUsage & LiteralUsage => usage.kind !== "token" && !usage.tokenRef;

const NEAR_MISS_RGB_THRESHOLD = 25;
const NEAR_MISS_NUMERIC_THRESHOLD = 0.05; // motion durations/delay/stagger, e.g. seconds
const NEAR_MISS_LENGTH_PX_THRESHOLD = 2; // font sizes and spacing
// Spring params run on a much larger, param-specific scale than a duration
// in seconds (stiffness commonly ~50-500, mass ~0.5-5, damping ~5-50) — a
// single shared absolute threshold would be meaningless across all three,
// so this is a relative tolerance (5% of the token's own value) instead.
const NEAR_MISS_SPRING_RELATIVE_THRESHOLD = 0.05;

// An "unrecognized" value keeps a nearest-token hint only while the token is
// plausibly what the author meant. Past these limits the "nearest" token is
// just the least-far one (near-black pointed at a red token), which reads as a
// broken scanner, so no nearestToken is reported at all.
const NEAREST_HINT_RGB_THRESHOLD = 40;
const NEAREST_HINT_NUMERIC_THRESHOLD = 0.25;
const NEAREST_HINT_LENGTH_PX_THRESHOLD = 4;
const NEAREST_HINT_SPRING_RELATIVE_THRESHOLD = 0.25;

// The finding for a value that matches no token: the hint is attached only
// when `distance` is within `hintLimit`.
function unrecognized(usage: LiteralUsage, nearestToken: string | undefined, distance: number, hintLimit: number): Finding {
  if (nearestToken === undefined || distance > hintLimit) return { ...usage, severity: "unrecognized" };
  return { ...usage, severity: "unrecognized", nearestToken };
}

function colorDistance(a: Rgb, b: Rgb): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

// An opaque colour is never pointed at a translucent token: #ffffff is not
// rgba(255,255,255,0.06), however close the RGB channels are. The other way
// round is fine: a tint of a token colour is that token at lower opacity.
const ALPHA_TOLERANCE = 0.02;
const ROUNDING_DISTANCE = Math.sqrt(3);

function diffColor(usage: LiteralUsage, tokens: GroundTruth["tokens"]): Finding {
  const usageRgb = parseColor(usage.rawValue);
  if (!usageRgb) {
    return { ...usage, severity: "unrecognized" };
  }
  const usageAlpha = parseAlpha(usage.rawValue);

  // Nearest overall, and nearest whose name fits the colour's role (a
  // background shouldn't be pointed at a text token).
  type Near = { name: string; distance: number; converted: boolean };
  let nearest: Near | undefined;
  let nearestFitting: Near | undefined;
  const isExact = (color: string) => /^(?:#|rgb)/i.test(color.trim()); // hex and rgb() name whole channel steps
  for (const [name, value] of Object.entries(tokens)) {
    const tokenRgb = parseColor(value);
    // An opaque colour never points at a more transparent token.
    if (!tokenRgb || parseAlpha(value) < usageAlpha - ALPHA_TOLERANCE) continue;
    const distance = colorDistance(usageRgb, tokenRgb);
    const converted = !isExact(usage.rawValue) || !isExact(value);
    if (!nearest || distance < nearest.distance) nearest = { name, distance, converted };
    if (!roleConflicts(usage.role, name) && (!nearestFitting || distance < nearestFitting.distance)) {
      nearestFitting = { name, distance, converted };
    }
  }
  if (!nearest) return { ...usage, severity: "unrecognized" };

  const best = nearestFitting && nearestFitting.distance <= NEAR_MISS_RGB_THRESHOLD ? nearestFitting : nearest;
  // A tint of a token colour (the token at lower opacity) is on-system.
  // For hsl() and oklch() one step per channel is rounding. Between hex and rgb() values it is a different colour.
  if (best.distance <= (best.converted ? ROUNDING_DISTANCE : 0)) return { ...usage, severity: "match", nearestToken: best.name };
  if (best.distance <= NEAR_MISS_RGB_THRESHOLD) return { ...usage, severity: "near-miss", nearestToken: best.name };
  return unrecognized(usage, best.name, best.distance, NEAREST_HINT_RGB_THRESHOLD);
}

// Only these leaf names represent a duration in seconds — comparing a
// scanned `duration: 0.8` against unrelated numeric leaves like `opacity`,
// `stiffness`, or `damping` produces a nonsensical "nearest" match purely
// by numeric proximity, since those are different units entirely.
const DURATION_LEAF_NAMES = new Set(["duration", "delay", "stagger"]);
const EASE_LEAF_NAMES = new Set(["ease", "easing"]);
const SPRING_LEAF_NAMES = new Set(["mass", "stiffness", "damping"]);

function isDurationLeaf(path: string): boolean {
  return DURATION_LEAF_NAMES.has(path.split(".").pop() ?? "");
}
function isEaseLeaf(path: string): boolean {
  return EASE_LEAF_NAMES.has(path.split(".").pop() ?? "");
}
function isSpringLeaf(path: string, leafHint: string): boolean {
  return path.split(".").pop() === leafHint;
}

function diffMotion(usage: LiteralUsage, motion: GroundTruth["motion"]): Finding {
  const usageNum = Number(usage.rawValue);
  const isNumeric = !Number.isNaN(usageNum);

  // A spring param (mass/stiffness/damping) is tagged with leafHint by
  // extract.ts and needs its own matching path entirely — it must only
  // ever compare against the same-named leaf, never against durations or
  // each other, since the three params share no common scale.
  if (usage.leafHint && SPRING_LEAF_NAMES.has(usage.leafHint)) {
    const candidates = motion.filter((t) => isSpringLeaf(t.path, usage.leafHint!));
    let nearestToken: string | undefined;
    let nearestDistance = Infinity;
    let exact = false;

    for (const token of candidates) {
      if (typeof token.value !== "number") continue;
      const distance = Math.abs(usageNum - token.value);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestToken = token.path;
        exact = distance === 0;
      }
    }

    if (exact) return { ...usage, severity: "match", nearestToken };
    const nearestTokenValue = candidates.find((t) => t.path === nearestToken)?.value;
    const relativeThreshold =
      typeof nearestTokenValue === "number"
        ? Math.abs(nearestTokenValue) * NEAR_MISS_SPRING_RELATIVE_THRESHOLD
        : 0;
    if (nearestDistance <= relativeThreshold) {
      return { ...usage, severity: "near-miss", nearestToken };
    }
    return unrecognized(usage, nearestToken, nearestDistance, (typeof nearestTokenValue === "number" ? Math.abs(nearestTokenValue) : 0) * NEAREST_HINT_SPRING_RELATIVE_THRESHOLD);
  }

  const candidates = motion.filter((t) => (isNumeric ? isDurationLeaf(t.path) : isEaseLeaf(t.path)));

  let nearestToken: string | undefined;
  let nearestDistance = Infinity;
  let exact = false;

  for (const token of candidates) {
    if (isNumeric && typeof token.value === "number") {
      const distance = Math.abs(usageNum - token.value);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestToken = token.path;
        exact = distance === 0;
      }
    } else if (!isNumeric && String(token.value) === usage.rawValue) {
      nearestToken = token.path;
      nearestDistance = 0;
      exact = true;
      break;
    }
  }

  if (exact) return { ...usage, severity: "match", nearestToken };
  if (isNumeric && nearestDistance <= NEAR_MISS_NUMERIC_THRESHOLD) {
    return { ...usage, severity: "near-miss", nearestToken };
  }
  return unrecognized(usage, nearestToken, nearestDistance, NEAREST_HINT_NUMERIC_THRESHOLD);
}

// Root font-size assumption for converting rem/em to px — the standard
// browser default. Good enough for near-miss comparison purposes; this
// isn't trying to resolve a page's actual computed root size.
const ROOT_PX = 16;

function toPx(value: string): number | null {
  const m = /^([\d.]+)(px|rem|em)$/.exec(value.trim());
  if (!m) return null;
  const num = Number(m[1]);
  if (m[2] === "px") return num;
  return num * ROOT_PX;
}

// Tailwind's `--text-*` namespace, or any name that says "font size"
// (`--font-size-md`, Tokens Studio's `--fontSizes-base`).
const FONT_SIZE_NAME_RE = /^--text-|font-?sizes?/i;
// Non-typography length namespaces (e.g. shadcn's `--radius: 0.5rem`) must
// never be compared against `font-size` even in the fallback pool.
const NON_FONT_SIZE_NAME_RE =
  /(?:^|[-_])(radius|rounded|spacing|space|gap|padding|margin|border|width|height|blur|breakpoint|container)(?:[-_]|$)/i;

type TokenEntry = [name: string, value: string];

// A font size should only drift from font-size tokens, not from a radius or a
// spacing step that happens to share a length. When the theme names no
// font-size tokens at all, non-excluded length tokens (e.g. `--size-body`)
// are still compared.
function fontSizeCandidates(tokens: GroundTruth["tokens"]): TokenEntry[] {
  const lengths = Object.entries(tokens).filter(([, value]) => toPx(value) !== null);
  const named = lengths.filter(([name]) => FONT_SIZE_NAME_RE.test(name));
  if (named.length > 0) return named;
  return lengths.filter(([name]) => !NON_FONT_SIZE_NAME_RE.test(name));
}

// Named spacing steps only (`--spacing-4`, `--space-md`, `--gap-sm`). Tailwind
// v4's bare `--spacing` is a multiplier base, not a step, so it is left out.
const SPACING_NAME_RE = /^--(?:spacing|space|gap|padding|margin)[-_]./i;

function spacingCandidates(tokens: GroundTruth["tokens"]): TokenEntry[] {
  return Object.entries(tokens).filter(([name, value]) => SPACING_NAME_RE.test(name) && toPx(value) !== null);
}

// Radius tokens only (`--radius`, `--radius-md`, `--rounded-lg`). Spacing steps stay out, even when the pixel size matches.
const RADIUS_NAME_RE = /^--(?:radius|rounded)(?:[-_].+)?$/i;

function radiusCandidates(tokens: GroundTruth["tokens"]): TokenEntry[] {
  return Object.entries(tokens).filter(([name, value]) => RADIUS_NAME_RE.test(name) && toPx(value) !== null);
}

// Computed `border-radius` is one length, or two to four equal corners. Mixed corners and percentages are not a single token.
function singleRadiusLength(value: string): string | null {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0];
  if (parts.length >= 2 && parts.length <= 4 && parts.every((part) => part === parts[0])) return parts[0];
  return null;
}

/** Lens radius lookup. The scanner does not check radius, and this never falls back to spacing tokens. */
export function diffRadius(rawValue: string, tokens: GroundTruth["tokens"]): Pick<Finding, "severity" | "nearestToken"> {
  const length = singleRadiusLength(rawValue);
  const candidates = radiusCandidates(tokens);
  if (!length || candidates.length === 0) return { severity: "unrecognized" };
  const finding = diffLength({ file: "", line: 0, kind: "spacing", rawValue: length }, candidates);
  return { severity: finding.severity, ...(finding.nearestToken ? { nearestToken: finding.nearestToken } : {}) };
}

// Tailwind's own default type and spacing scales (v4's theme). A Tailwind project that declares no steps still has these.
const TAILWIND_TYPE_SCALE: Record<string, string> = {
  "--text-xs": "0.75rem", "--text-sm": "0.875rem", "--text-base": "1rem", "--text-lg": "1.125rem", "--text-xl": "1.25rem",
  "--text-2xl": "1.5rem", "--text-3xl": "1.875rem", "--text-4xl": "2.25rem", "--text-5xl": "3rem", "--text-6xl": "3.75rem",
  "--text-7xl": "4.5rem", "--text-8xl": "6rem", "--text-9xl": "8rem",
};

// Utilities such as `p-4` are `var(--spacing) * 4`; these are the named steps.
const TAILWIND_SPACING_SCALE: Record<string, string> = {
  ...Object.fromEntries(TAILWIND_SPACING_STEPS.map((step) => [`--spacing-${step}`, `${step * 0.25}rem`])),
  "--spacing-px": "1px",
};

/**
 * With `tailwindDefaults: "flag"`, a theme that declares no font-size steps (or no spacing steps) is judged against
 * Tailwind's default scale for that kind, so `px-[18px]` or `text-[12.5px]` is no longer invisible. A theme that
 * declares its own steps keeps them. Without `flag`, nothing changes.
 */
function withTailwindScales(groundTruth: GroundTruth): { truth: GroundTruth; implied: Set<string> } {
  if (groundTruth.tailwindDefaults !== "flag") return { truth: groundTruth, implied: new Set() };
  const implied: Record<string, string> = {};
  if (spacingCandidates(groundTruth.tokens).length === 0) {
    Object.assign(implied, TAILWIND_SPACING_SCALE);
  }
  if (fontSizeCandidates(groundTruth.tokens).length === 0) Object.assign(implied, TAILWIND_TYPE_SCALE);
  return { truth: { ...groundTruth, tokens: { ...groundTruth.tokens, ...implied } }, implied: new Set(Object.keys(implied)) };
}

function diffLength(usage: LiteralUsage, candidates: TokenEntry[]): Finding {
  const exactMatch = candidates.find(([, value]) => value === usage.rawValue);
  if (exactMatch) {
    return { ...usage, severity: "match", nearestToken: exactMatch[0] };
  }

  const usagePx = toPx(usage.rawValue);
  if (usagePx === null) {
    return { ...usage, severity: "unrecognized" };
  }

  let nearestToken: string | undefined;
  let nearestDistance = Infinity;

  for (const [name, value] of candidates) {
    const tokenPx = toPx(value);
    if (tokenPx === null) continue;
    const distance = Math.abs(usagePx - tokenPx);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestToken = name;
    }
  }

  // 0.875rem and 14px are the same size, so an exact pixel match is a match.
  if (nearestDistance === 0) {
    return { ...usage, severity: "match", nearestToken };
  }
  if (nearestDistance <= NEAR_MISS_LENGTH_PX_THRESHOLD) {
    return { ...usage, severity: "near-miss", nearestToken };
  }
  return unrecognized(usage, nearestToken, nearestDistance, NEAREST_HINT_LENGTH_PX_THRESHOLD);
}

// A usage can only drift from a token that exists: with no color tokens, every
// color would be "unrecognized", which is noise, not a finding.
function hasTokensFor(kind: LiteralUsage["kind"], groundTruth: GroundTruth): boolean {
  if (kind === "motion") return groundTruth.motion.length > 0;
  if (kind === "color") return Object.values(groundTruth.tokens).some((value) => parseColor(value) !== null);
  if (kind === "spacing") return spacingCandidates(groundTruth.tokens).length > 0;
  return fontSizeCandidates(groundTruth.tokens).length > 0;
}

// Tailwind's default palette entry `name` is "off system" when the theme does not define it. A reference to
// one is only reported in "flag" mode; otherwise it is dropped, as every non-token reference always was.
const isTailwindDefaultColour = (name: string, groundTruth: GroundTruth): boolean =>
  name in TAILWIND_DEFAULT_COLORS && groundTruth.tokens[name] === undefined;

/**
 * How many Tailwind default colour uses a scan leaves out of its findings, so a report can say so. Counts
 * the same uses that "flag" mode would report; zero when the theme has no colour tokens to compare against.
 */
export function countIgnoredTailwindDefaults(usages: RawUsage[], groundTruth: GroundTruth): number {
  if (!hasTokensFor("color", groundTruth)) return 0;
  return usages.filter((usage) => usage.tokenRef && isTailwindDefaultColour(usage.tokenRef, groundTruth)).length;
}

/** How many font sizes and spacing values a scan could not judge, because the theme declares no steps for them and `flag` is off. */
export function countUncheckedSizes(usages: RawUsage[], groundTruth: GroundTruth): number {
  if (groundTruth.tailwindDefaults === "flag") return 0;
  const checked = { "font-size": hasTokensFor("font-size", groundTruth), spacing: hasTokensFor("spacing", groundTruth) };
  return usages.filter((u) => u.spacingStep !== undefined || ((u.kind === "font-size" || u.kind === "spacing") && !checked[u.kind])).length;
}

/** How many drifting values ignore comments keep out of the findings. `ignored` comes from extractFromContent. */
export function countHiddenDrift(ignored: RawUsage[], groundTruth: GroundTruth): number {
  return diffUsages(ignored, groundTruth).filter((f) => f.kind !== "motion" && f.severity !== "match").length;
}

// Tailwind's greys. Every other palette name says the colour is meant to have a hue.
const NEUTRAL_PALETTES = new Set(["slate", "gray", "zinc", "neutral", "stone", "mauve", "olive", "mist", "taupe", "white", "black"]);
// Channels closer together than this read as grey; hues further apart than this are different colours.
const GREY_CHANNEL_SPREAD = 8;
const SAME_HUE_DEGREES = 40;

/** Hue in degrees, or null for a grey. */
function hueOf([r, g, b]: Rgb): number | null {
  const max = Math.max(r, g, b);
  const spread = max - Math.min(r, g, b);
  if (spread < GREY_CHANNEL_SPREAD) return null;
  const sector = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return sector * 60;
}

// In RGB a pale tint is only a few steps from near-white, so `bg-red-50` would be pointed at a sidebar grey,
// or at another colour's tint. A default with a hue is only compared with theme colours of a similar hue.
function comparableTokens(name: string, tokens: GroundTruth["tokens"]): GroundTruth["tokens"] {
  const palette = name.replace(/^--color-/, "").replace(/-\d+$/, "");
  const rgb = parseColor(TAILWIND_DEFAULT_COLORS[name]);
  const hue = !NEUTRAL_PALETTES.has(palette) && rgb ? hueOf(rgb) : null;
  if (hue === null) return tokens;
  return Object.fromEntries(
    Object.entries(tokens).filter(([, value]) => {
      const other = parseColor(value);
      const otherHue = other ? hueOf(other) : null;
      if (otherHue === null) return false;
      const apart = Math.abs(hue - otherHue);
      return Math.min(apart, 360 - apart) <= SAME_HUE_DEGREES;
    })
  );
}

// A Tailwind default colour the theme lacks, judged by how far its value is from the theme's colours. Never a
// match: the code names a Tailwind default, not a token, even if a token happens to have the same value.
function diffTailwindDefault(usage: RawUsage, groundTruth: GroundTruth): Finding {
  const name = usage.tokenRef as string;
  const { tokenRef: _ref, paletteClass: _class, ...rest } = usage;
  void _ref;
  void _class;
  const probe = diffColor({ ...rest, kind: "color", rawValue: TAILWIND_DEFAULT_COLORS[name] }, comparableTokens(name, groundTruth.tokens));
  return {
    ...rest,
    kind: "color",
    rawValue: usage.rawValue,
    severity: probe.severity === "match" ? "near-miss" : probe.severity,
    ...(probe.nearestToken ? { nearestToken: probe.nearestToken } : {}),
    origin: "tailwind-default",
    defaultToken: name,
  };
}

// A `var(--name)` usage of a real token is a match, of the kind the token's
// value says. References to anything that isn't a design token are dropped.
function diffTokenRef(usage: RawUsage, groundTruth: GroundTruth): Finding | null {
  const name = usage.tokenRef as string;
  const value = groundTruth.tokens[name];
  const flagging = groundTruth.tailwindDefaults === "flag";
  if (value === undefined) {
    return flagging && isTailwindDefaultColour(name, groundTruth) && hasTokensFor("color", groundTruth)
      ? diffTailwindDefault(usage, groundTruth)
      : null;
  }
  // A palette class is only checked when asked to: scoring it by default would change every existing score.
  if (usage.paletteClass && !flagging) return null;
  let kind: Finding["kind"] | null = null;
  if (parseColor(value) !== null) kind = "color";
  else if (fontSizeCandidates(groundTruth.tokens).some(([n]) => n === name)) kind = "font-size";
  else if (spacingCandidates(groundTruth.tokens).some(([n]) => n === name)) kind = "spacing";
  if (kind === null) return null;
  const { tokenRef: _ref, paletteClass: _class, ...rest } = usage;
  void _ref;
  void _class;
  return { ...rest, kind, severity: "match", nearestToken: name };
}

// `p-4.5` is a value between Tailwind's steps written as a class. Tailwind v4 always has its own steps, so it is judged
// against those as well as the theme's. A theme that changes the `--spacing` base gives the numbers another meaning.
function diffSpacingClass(usage: RawUsage, step: number, groundTruth: GroundTruth): Finding | null {
  const base = groundTruth.tokens["--spacing"];
  if (groundTruth.tailwindDefaults !== "flag" || (base !== undefined && toPx(base) !== 4)) return null;
  const { spacingStep: _step, tokenRef: _ref, ...rest } = usage;
  void _step;
  void _ref;
  const own = spacingCandidates(groundTruth.tokens);
  const found = diffLength({ ...rest, kind: "spacing", rawValue: `${step * 4}px` }, [...own, ...Object.entries(TAILWIND_SPACING_SCALE)]);
  const implied = found.nearestToken !== undefined && !own.some(([name]) => name === found.nearestToken);
  return { ...found, rawValue: usage.rawValue, spacingClass: true, ...(implied ? { impliedScale: true as const } : {}) };
}

// A new token can be called anything (`--plan-space-sm`, `--card-px`), so any word that says spacing or type counts.
const NEW_SPACING_RE = /(?:^|[-_])(?:spac(?:e|ing)|gap|pad|padding|margin|[pm][xytrbl])(?:[-_]|$)/i;
const NEW_FONT_SIZE_RE = /(?:^|[-_])(?:text|font(?:[-_]?sizes?)?)(?:[-_]|$)/i;

/** A size or spacing token that adds nothing over a step that was already there. */
export interface CopiedSizeToken {
  name: string;
  value: string;
  nearest: string;
}

/**
 * Size and spacing tokens in `after` but not in `before` that sit within the near-miss distance of a step `before`
 * already had (its own, or Tailwind's default scale when it declares none). That is a raw value given a name, such as
 * `--spacing-inv-11: 11px`. Redefining a default step (`--text-sm`) is a real choice and is not reported.
 */
export function copiedSizeTokens(before: GroundTruth["tokens"], after: GroundTruth["tokens"]): CopiedSizeToken[] {
  const { truth } = withTailwindScales({ tokens: before, motion: [], tailwindDefaults: "flag" });
  const pools: [RegExp, TokenEntry[]][] = [[NEW_SPACING_RE, spacingCandidates(truth.tokens)], [NEW_FONT_SIZE_RE, fontSizeCandidates(truth.tokens)]];
  return Object.entries(after).flatMap(([name, value]) => {
    // `--text-sm--line-height` belongs to a step, it is not one.
    if (name in truth.tokens || name.includes("--", 2) || toPx(value) === null) return [];
    const pool = pools.find(([re]) => re.test(name))?.[1];
    if (!pool) return [];
    const { severity, nearestToken } = diffLength({ file: "", line: 0, kind: "spacing", rawValue: value }, pool);
    return severity === "unrecognized" || !nearestToken ? [] : [{ name, value, nearest: nearestToken }];
  });
}

export function diffUsages(usages: RawUsage[], truth: GroundTruth): Finding[] {
  const { truth: groundTruth, implied } = withTailwindScales(truth);
  const comparableKinds = new Set(
    (["color", "font-size", "spacing", "motion"] as const).filter((kind) => hasTokensFor(kind, groundTruth))
  );
  const refs = usages.filter((usage) => usage.tokenRef).map((usage) => diffTokenRef(usage, groundTruth));
  const literals = usages.filter(isLiteral).filter((usage) => comparableKinds.has(usage.kind)).map((usage) => {
    if (usage.kind === "color") return diffColor(usage, groundTruth.tokens);
    if (usage.kind === "motion") return diffMotion(usage, groundTruth.motion);
    if (usage.kind === "font-size") return diffLength(usage, fontSizeCandidates(groundTruth.tokens));
    return diffLength(usage, spacingCandidates(groundTruth.tokens));
  });
  const classes = usages.map((usage) => (usage.spacingStep === undefined ? null : diffSpacingClass(usage, usage.spacingStep, truth)));
  const findings = [...literals, ...[...refs, ...classes].filter((f): f is Finding => f !== null)];
  return implied.size === 0 ? findings : findings.map((f) => (f.nearestToken && implied.has(f.nearestToken) ? { ...f, impliedScale: true as const } : f));
}
