import type { Finding } from "./types.js";

// Directives that open an exception. `-end` closes one, so it is not counted.
const DIRECTIVE_RE = /maddox-ignore(?:-next-line|-start)?\b/g;

export function countIgnoreDirectives(content: string): number {
  return content.match(DIRECTIVE_RE)?.length ?? 0;
}

/** The same text with every directive disabled (same length, so line numbers and columns hold). */
export function neutraliseIgnores(content: string): string {
  return content.replace(/maddox-ignore/g, "maddox_ignore");
}

/**
 * What to tell the agent when its edit added ignore comments (setting `ignoreComments: "flag"`): how many, and the values
 * they hide, so the suppression is visible instead of looking like a clean check.
 */
export function ignoreNote(added: number, hidden: Finding[]): string {
  const hides = hidden.length === 0
    ? ""
    : `, which hide${added === 1 ? "s" : ""} ${hidden.length} value${hidden.length === 1 ? "" : "s"} from the check: ` +
      hidden.slice(0, 6).map((f) => `line ${f.line}: ${f.rawValue} (${f.kind})`).join("; ") + (hidden.length > 6 ? "; ..." : "");
  return (
    `Maddox ignore comments: this edit added ${added} maddox-ignore comment${added === 1 ? "" : "s"}${hides}.\n` +
    `Ignore comments are for exceptions the user has asked for. If the user did not ask for these, remove the comments and use ` +
    `the nearest token instead, or ask the user which they want.`
  );
}
