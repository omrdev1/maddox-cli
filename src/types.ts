export type TokenMap = Record<string, string>;

export interface MotionToken {
  path: string; // e.g. "progress.duration"
  value: number | string;
}

/**
 * What to do with Tailwind's default palette (`bg-red-500`) when your theme does not define that colour.
 * "ignore" (the default) leaves it alone, as before; "flag" reports it like any other off-system colour.
 */
export type TailwindDefaultsMode = "ignore" | "flag";

export interface GroundTruth {
  tokens: TokenMap;
  motion: MotionToken[];
  tailwindDefaults?: TailwindDefaultsMode;
}

// Maps a component-name pattern (matched against each scanned file's
// basename) to the list of state names that component kind must cover,
// e.g. { "Button": ["disabled", "loading"], "*Input": ["error", "disabled"] }.
export type StateContract = Record<string, string[]>;

// How a suggestion must be written to stay valid where the literal sits:
// "tailwind" = the literal is a whole arbitrary-value bracket (`bg-[#123]`),
// which needs a type hint (`bg-[color:var(--x)]`) because Tailwind cannot
// infer a var()'s type; "js-number" = a bare JS number (`fontSize: 15`),
// which must become a quoted string (`fontSize: "var(--x)"`).
export type FixStyle = "tailwind" | "js-number";

export type Severity = "match" | "near-miss" | "unrecognized" | "missing";

/** What a colour value is used for, read from the property it sits in. */
export type ColorRole = "bg" | "text" | "border";

export interface Finding {
  file: string;
  line: number;
  kind: "color" | "spacing" | "font-size" | "motion" | "state";
  rawValue: string;
  severity: Severity;
  nearestToken?: string;
  // Exact position and source text of the value (1-based column), so
  // --apply-fixes edits that one spot rather than every equal string on
  // the line. Set by extract.ts; absent on state findings.
  column?: number;
  literal?: string;
  fixStyle?: FixStyle;
  // True when the nearest step is one of Tailwind's own default steps rather than a token the theme declares.
  impliedScale?: true;
  // True when the value is a spacing class between Tailwind's named steps (`p-4.5`): `rawValue` is then the class.
  spacingClass?: true;
  // The value has a minus in front of it that a token reference cannot follow (`ml-[-3px]`), so it gets no suggestion.
  negated?: true;
  // What the colour is used for, from the property it sits in. Used to
  // avoid suggesting, say, a text token for a background.
  role?: ColorRole;
  // True when the colour is a stop inside a CSS gradient.
  inGradient?: boolean;
  // A suggested source replacement for `rawValue`, only ever set for
  // "near-miss" or "match"-adjacent findings with a resolvable
  // nearestToken — see suggestFix.ts. Left undefined (never an empty
  // string) when no safe mechanical suggestion exists, e.g. a "missing"
  // state finding, which needs a human to add real handling, not a
  // value swap.
  suggestion?: string;
  // Set when the colour is one of Tailwind's own defaults that the theme does not define (`bg-red-500`,
  // or a compiled `var(--color-red-500)`), and `defaultToken` names it. Only present in "flag" mode.
  origin?: "tailwind-default";
  defaultToken?: string;
}

export interface ScanResult {
  findings: Finding[];
  filesScanned: number;
  // How many Tailwind default colour uses were left out of the findings because tailwindDefaults is
  // "ignore". Only set when it is more than zero.
  tailwindDefaultsIgnored?: number;
  // Font sizes and spacing values nothing could be said about, and drifting values hidden by ignore comments.
  // Only set when more than zero, so a clean result can say what it does not cover.
  sizesUnchecked?: number;
  hiddenByIgnore?: number;
}
