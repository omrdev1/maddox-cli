import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { MaddoxConfig } from "./config.js";
import { copiedSizeTokens, type CopiedSizeToken } from "./diff.js";
import { declaredProperties, parseThemeCss } from "./themeCss.js";

/**
 * The size tokens the theme file has gained since the last commit that only copy a raw value. Empty unless
 * `tailwindDefaults` is "flag", and empty when git has no earlier version to compare with.
 */
export function copiedSinceCommit(config: MaddoxConfig, git: (args: string[], cwd: string) => string | null): CopiedSizeToken[] {
  if (config.tailwindDefaults !== "flag") return [];
  const before = git(["show", `HEAD:./${basename(config.theme)}`], dirname(config.theme));
  if (before === null) return [];
  const after = readFileSync(config.theme, "utf8");
  if (after === before) return [];
  const had = declaredProperties(before);
  const added = Object.fromEntries(Object.entries(declaredProperties(after)).filter(([name]) => !(name in had)));
  return copiedSizeTokens(parseThemeCss(before), added);
}

const MAX_NAMED = 8;

export function sizeTokenNote(copied: CopiedSizeToken[]): string {
  const one = copied.length === 1;
  const listed = copied.slice(0, MAX_NAMED).map((t) => `${t.name} (${t.value}), nearest existing step ${t.nearest}`).join("; ");
  return (
    `Maddox size tokens: the theme file has ${copied.length} new size token${one ? "" : "s"} that only cop${one ? "ies a raw value" : "y raw values"} ` +
    `close to a step the project already has: ${listed}${copied.length > MAX_NAMED ? "; ..." : ""}.\n` +
    `Use the existing step and remove the new token${one ? "" : "s"}, unless the user asked for ${one ? "this step" : "these steps"}.`
  );
}
