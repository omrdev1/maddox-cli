import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigError, resolveInside } from "./config.js";

/**
 * The Lens edit queue: what a person queued from the browser overlay (token snaps and pinned notes), kept in one
 * project file so a coding agent can read it through MCP. The shape matches the /lens playground's QueuedVisualEdit.
 * This is the only file the Lens tools ever write. They never write source files.
 */
export const LENS_QUEUE_FILE = ".maddox/lens-edits.json";

const QUEUE_VERSION = 1;
const MAX_QUEUE_BYTES = 1_000_000;
const MAX_EDITS = 500;
const MAX_FIELD = 2_000;
/** How far from the recorded line to look: code moves a little between queuing an edit and an agent applying it. */
const LINE_WINDOW = 3;

export class LensQueueError extends Error {}

export interface QueuedVisualEdit {
  id: string;
  elementId: string;
  elementName: string;
  file: string;
  line: number;
  kind: "token-snap" | "agent-note";
  property?: string;
  before: string;
  after: string;
  token?: string;
  note?: string;
  createdAt: string;
}

export type EditStatus = "pending" | "applied" | "open" | "unverifiable";

export interface EditStatusResult {
  status: EditStatus;
  reason: string;
}

function str(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_FIELD;
}

function asEdit(value: unknown): QueuedVisualEdit | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.kind !== "token-snap" && v.kind !== "agent-note") return null;
  if (!str(v.id) || !v.id || !str(v.elementId) || !str(v.elementName) || !str(v.file)) return null;
  if (!str(v.before) || !str(v.after) || !str(v.createdAt)) return null;
  if (typeof v.line !== "number" || !Number.isInteger(v.line) || v.line < 1) return null;
  if (v.property !== undefined && !str(v.property)) return null;
  if (v.token !== undefined && !str(v.token)) return null;
  if (v.note !== undefined && !str(v.note)) return null;
  if (v.kind === "token-snap" && !v.token) return null;
  return {
    id: v.id,
    elementId: v.elementId,
    elementName: v.elementName,
    file: v.file,
    line: v.line,
    kind: v.kind,
    ...(v.property !== undefined ? { property: v.property as string } : {}),
    before: v.before,
    after: v.after,
    ...(v.token !== undefined ? { token: v.token as string } : {}),
    ...(v.note !== undefined ? { note: v.note as string } : {}),
    createdAt: v.createdAt,
  };
}

/** Read the queue. A missing file is an empty queue; a broken file is an error, never silently emptied. */
export function readQueue(root: string): QueuedVisualEdit[] {
  const file = join(root, LENS_QUEUE_FILE);
  if (!existsSync(file)) return [];
  if (statSync(file).size > MAX_QUEUE_BYTES) {
    throw new LensQueueError(`${LENS_QUEUE_FILE} is too large to read (over ${MAX_QUEUE_BYTES} bytes).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new LensQueueError(`${LENS_QUEUE_FILE} is not valid JSON. Fix or delete it.`);
  }
  const obj = parsed as { version?: unknown; edits?: unknown } | null;
  if (!obj || obj.version !== QUEUE_VERSION || !Array.isArray(obj.edits)) {
    throw new LensQueueError(`${LENS_QUEUE_FILE} has an unsupported version (expected ${QUEUE_VERSION}).`);
  }
  const edits: QueuedVisualEdit[] = [];
  for (const raw of obj.edits.slice(0, MAX_EDITS)) {
    const edit = asEdit(raw);
    if (edit) edits.push(edit);
  }
  return edits;
}

/** Write the queue atomically (temp file then rename) so a reader never sees half a file. */
export function writeQueue(root: string, edits: QueuedVisualEdit[]): void {
  const file = join(root, LENS_QUEUE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: QUEUE_VERSION, edits }, null, 2)}\n`);
  renameSync(temp, file);
}

const isSnapOf = (e: QueuedVisualEdit, id: string) => e.kind === "token-snap" && e.id === id;

/**
 * Add an edit, newest first. A second snap of the same property replaces the first but keeps the first 'before', so
 * the edit still reads from the original value to the final token. Snapping back to where it started removes it.
 */
export function addEdit(root: string, edit: QueuedVisualEdit): QueuedVisualEdit {
  const existing = readQueue(root);
  const previous = edit.kind === "token-snap" ? existing.find((e) => isSnapOf(e, edit.id)) : undefined;
  const next: QueuedVisualEdit = previous ? { ...edit, before: previous.before } : edit;
  const rest = existing.filter((e) => e.id !== edit.id);
  if (next.kind === "token-snap" && next.before === next.after) {
    writeQueue(root, rest);
    return next;
  }
  if (rest.length >= MAX_EDITS) throw new LensQueueError(`The Lens queue is full (${MAX_EDITS} edits). Resolve some first.`);
  writeQueue(root, [next, ...rest]);
  return next;
}

/** Remove one edit by id. Returns whether it was there. */
export function removeEdit(root: string, id: string): boolean {
  const edits = readQueue(root);
  const next = edits.filter((e) => e.id !== id);
  if (next.length === edits.length) return false;
  writeQueue(root, next);
  return true;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The ways a token can show up in source: `var(--x)`, the bare `--x`, or a Tailwind class like `text-brand`. */
function tokenIsUsed(text: string, token: string, after: string): boolean {
  if (text.includes(after) || text.includes(token)) return true;
  const suffix = token.replace(/^--(?:color|spacing|text|font|radius|shadow|ease|duration)-/, "");
  if (!suffix || suffix === token) return false;
  return new RegExp(`(?:^|[\\s"'\`:])[a-z]+(?:-[a-z]+)*-${escapeRegExp(suffix)}(?=$|[\\s"'\`/])`, "m").test(text);
}

/**
 * Work out where an edit stands by reading the file it points at. This is a check of the text near the recorded
 * line, not a build: it says "applied" when the old value is gone and the token is used there, and "unverifiable"
 * rather than guessing when it cannot tell.
 */
export function editStatus(root: string, edit: QueuedVisualEdit): EditStatusResult {
  if (edit.kind === "agent-note") {
    return { status: "open", reason: "A note stays open until it is resolved." };
  }

  let path: string;
  try {
    path = resolveInside(root, edit.file);
  } catch (err) {
    if (err instanceof ConfigError) {
      return { status: "unverifiable", reason: `${edit.file} is outside the project, so it was not read.` };
    }
    return { status: "unverifiable", reason: `${edit.file} could not be resolved.` };
  }
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { status: "unverifiable", reason: `${edit.file} no longer exists.` };
  }
  if (statSync(path).size > MAX_QUEUE_BYTES * 5) {
    return { status: "unverifiable", reason: `${edit.file} is too large to check.` };
  }

  const lines = readFileSync(path, "utf8").split("\n");
  const from = Math.max(0, edit.line - 1 - LINE_WINDOW);
  const to = Math.min(lines.length, edit.line + LINE_WINDOW);
  const window = lines.slice(from, to).join("\n");

  if (edit.before && window.includes(edit.before)) {
    return { status: "pending", reason: `${edit.before} is still near line ${edit.line} of ${edit.file}.` };
  }
  if (edit.token && tokenIsUsed(window, edit.token, edit.after)) {
    return { status: "applied", reason: `${edit.before} is gone and ${edit.token} is used near line ${edit.line}.` };
  }
  return {
    status: "unverifiable",
    reason: `Neither ${edit.before} nor ${edit.token ?? edit.after} was found near line ${edit.line} of ${edit.file}.`,
  };
}
