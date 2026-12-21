import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseColor } from "./color.js";

/**
 * Finds where in your source an element probably comes from. A browser cannot know which line produced an element, so
 * this is a search, and every result says how it was found: "classes" (one line holds all of the element's classes) or
 * "value" (a line only holds the same value). It is a lead for the agent, not proof.
 */
export interface LocateInput {
  /** The element's class names. */
  classes: string[];
  /** Computed values to look for, e.g. "rgb(37, 99, 236)" or "19px". */
  values: string[];
}

export interface LocateCandidate {
  file: string;
  line: number;
  confidence: "classes" | "value";
  /** The value as written on that line (or the computed value when the line does not hold it). */
  literal: string;
  snippet: string;
}

const EXTENSIONS = /\.(?:tsx?|jsx?|mjs|html?|css|scss|vue|svelte|astro|mdx)$/i;
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".turbo", "dist", "build", ".maddox"]);
const MAX_FILES = 1500;
const MAX_FILE_BYTES = 500_000;
const MAX_MS = 3_000;
const MAX_RESULTS = 5;
const MAX_CLASSES = 8;

function toHex(rgb: [number, number, number]): string {
  return `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
}

/** The ways one computed value can be written in source. */
function variants(value: string): string[] {
  const out = new Set<string>();
  const trimmed = value.trim();
  if (!trimmed) return [];
  const rgb = parseColor(trimmed);
  if (rgb) {
    const hex = toHex(rgb);
    out.add(hex);
    if (/^#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3$/.test(hex)) out.add(`#${hex[1]}${hex[3]}${hex[5]}`);
  }
  out.add(trimmed);
  return [...out];
}

function hasClass(line: string, cls: string): boolean {
  let from = 0;
  for (;;) {
    const at = line.indexOf(cls, from);
    if (at === -1) return false;
    const before = at === 0 ? " " : line[at - 1];
    const after = at + cls.length >= line.length ? " " : line[at + cls.length];
    if (!/[\w-]/.test(before) && !/[\w-]/.test(after)) return true;
    from = at + 1;
  }
}

function walk(dir: string, out: string[], deadline: number): void {
  if (out.length >= MAX_FILES || Date.now() >= deadline) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES || Date.now() >= deadline) return;
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out, deadline);
    } else if (entry.isFile() && EXTENSIONS.test(entry.name)) {
      out.push(full);
    }
  }
}

export function locateSource(sourceDir: string, input: LocateInput, relativeTo: string = sourceDir): LocateCandidate[] {
  const classes = [...new Set(input.classes.map((c) => c.trim()).filter(Boolean))].slice(0, MAX_CLASSES);
  const literals = [...new Set(input.values.flatMap(variants))];
  if (classes.length === 0 && literals.length === 0) return [];

  const files: string[] = [];
  walk(sourceDir, files, Date.now() + MAX_MS);

  const hits: (LocateCandidate & { rank: number })[] = [];
  for (const full of files) {
    try {
      if (statSync(full).size > MAX_FILE_BYTES) continue;
    } catch {
      continue;
    }
    const lines = readFileSync(full, "utf8").split("\n");
    const file = relative(relativeTo, full).split(sep).join("/");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lower = line.toLowerCase();
      const foundLiteral = literals.find((l) => lower.includes(l.toLowerCase()));
      const literalText = foundLiteral ? line.slice(lower.indexOf(foundLiteral.toLowerCase()), lower.indexOf(foundLiteral.toLowerCase()) + foundLiteral.length) : undefined;
      const classMatch = classes.length > 0 && classes.every((c) => hasClass(line, c));
      if (!classMatch && !foundLiteral) continue;
      hits.push({
        file,
        line: i + 1,
        confidence: classMatch ? "classes" : "value",
        literal: literalText ?? input.values[0]?.trim() ?? "",
        snippet: line.trim().slice(0, 160),
        rank: classMatch ? (literalText ? 0 : 1) : 2,
      });
    }
  }
  return hits
    .sort((a, b) => a.rank - b.rank || a.file.localeCompare(b.file) || a.line - b.line)
    .slice(0, MAX_RESULTS)
    .map(({ rank: _rank, ...rest }) => rest);
}
