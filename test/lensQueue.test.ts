import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LENS_QUEUE_FILE,
  LensQueueError,
  editStatus,
  readQueue,
  removeEdit,
  writeQueue,
  type QueuedVisualEdit,
} from "../src/lensQueue.js";

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "maddox-lens-"));
  mkdirSync(join(root, "src"), { recursive: true });
  return root;
}

function snap(over: Partial<QueuedVisualEdit> = {}): QueuedVisualEdit {
  return {
    id: "snap-hero-color",
    elementId: "hero",
    elementName: "Hero button",
    file: "src/Hero.tsx",
    line: 3,
    kind: "token-snap",
    property: "color",
    before: "#2563ec",
    after: "var(--color-brand)",
    token: "--color-brand",
    createdAt: "2026-12-21T10:00:00.000Z",
    ...over,
  };
}

function note(over: Partial<QueuedVisualEdit> = {}): QueuedVisualEdit {
  return {
    id: "note-hero-1",
    elementId: "hero",
    elementName: "Hero button",
    file: "src/Hero.tsx",
    line: 3,
    kind: "agent-note",
    before: "-",
    after: "Make this feel calmer",
    note: "Make this feel calmer",
    createdAt: "2026-12-21T10:01:00.000Z",
    ...over,
  };
}

test("a project with no queue file has an empty queue", () => {
  const root = project();
  try {
    assert.deepEqual(readQueue(root), []);
    assert.equal(existsSync(join(root, ".maddox")), false, "reading must not create anything");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeQueue then readQueue round-trips and writes only the queue file", () => {
  const root = project();
  try {
    writeQueue(root, [snap(), note()]);
    assert.deepEqual(readQueue(root), [snap(), note()]);
    assert.deepEqual(readdirSync(join(root, ".maddox")), ["lens-edits.json"], "no temp files left behind");
    const raw = JSON.parse(readFileSync(join(root, LENS_QUEUE_FILE), "utf8"));
    assert.equal(raw.version, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed queue file is reported, not silently emptied", () => {
  const root = project();
  try {
    mkdirSync(join(root, ".maddox"));
    writeFileSync(join(root, LENS_QUEUE_FILE), "{ not json");
    assert.throws(() => readQueue(root), LensQueueError);
    writeFileSync(join(root, LENS_QUEUE_FILE), JSON.stringify({ version: 2, edits: [] }));
    assert.throws(() => readQueue(root), /version/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("entries with the wrong shape are dropped and the rest are kept", () => {
  const root = project();
  try {
    mkdirSync(join(root, ".maddox"));
    writeFileSync(
      join(root, LENS_QUEUE_FILE),
      JSON.stringify({ version: 1, edits: [snap(), { id: 5 }, { ...snap({ id: "x" }), kind: "delete-everything" }, note()] })
    );
    assert.deepEqual(readQueue(root).map((e) => e.id), ["snap-hero-color", "note-hero-1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an oversized queue file is refused", () => {
  const root = project();
  try {
    mkdirSync(join(root, ".maddox"));
    writeFileSync(join(root, LENS_QUEUE_FILE), JSON.stringify({ version: 1, edits: [], pad: "x".repeat(2_000_000) }));
    assert.throws(() => readQueue(root), /too large/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a snap is pending while the old value is still near its line", () => {
  const root = project();
  try {
    writeFileSync(join(root, "src/Hero.tsx"), `export const A = 1;\n\nconst s = { color: "#2563ec" };\n`);
    assert.equal(editStatus(root, snap()).status, "pending");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a snap is applied once the old value is gone and the token is used (CSS var)", () => {
  const root = project();
  try {
    writeFileSync(join(root, "src/Hero.tsx"), `export const A = 1;\n\nconst s = { color: "var(--color-brand)" };\n`);
    assert.equal(editStatus(root, snap()).status, "applied");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a snap is applied when a Tailwind class for the token replaces the value", () => {
  const root = project();
  try {
    writeFileSync(join(root, "src/Hero.tsx"), `export const A = 1;\n\nconst c = "text-brand px-4";\n`);
    assert.equal(editStatus(root, snap()).status, "applied");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a snap is unverifiable when neither the old value nor the token is found, and says so", () => {
  const root = project();
  try {
    writeFileSync(join(root, "src/Hero.tsx"), `export const A = 1;\n\nconst c = "something else";\n`);
    const s = editStatus(root, snap());
    assert.equal(s.status, "unverifiable");
    assert.match(s.reason, /line 3/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing file is unverifiable, not an error", () => {
  const root = project();
  try {
    assert.equal(editStatus(root, snap({ file: "src/Gone.tsx" })).status, "unverifiable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file outside the project is never read", () => {
  const root = project();
  const outside = mkdtempSync(join(tmpdir(), "maddox-outside-"));
  try {
    writeFileSync(join(outside, "secret.txt"), "#2563ec");
    symlinkSync(join(outside, "secret.txt"), join(root, "src/link.tsx"));
    for (const file of ["../../etc/passwd", "src/link.tsx", join(outside, "secret.txt")]) {
      const s = editStatus(root, snap({ file }));
      assert.equal(s.status, "unverifiable", file);
      assert.match(s.reason, /outside the project/, file);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a note stays open until it is resolved", () => {
  const root = project();
  try {
    assert.equal(editStatus(root, note()).status, "open");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removeEdit removes one edit by id and reports whether it existed", () => {
  const root = project();
  try {
    writeQueue(root, [snap(), note()]);
    assert.equal(removeEdit(root, "note-hero-1"), true);
    assert.deepEqual(readQueue(root).map((e) => e.id), ["snap-hero-color"]);
    assert.equal(removeEdit(root, "nope"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { addEdit } from "../src/lensQueue.js";

test("addEdit puts the newest first and a second snap of the same property replaces the first, keeping its original 'before'", () => {
  const root = project();
  try {
    addEdit(root, snap());
    addEdit(root, note());
    addEdit(root, snap({ id: "snap-hero-color", before: "var(--color-brand)", after: "var(--color-accent)", token: "--color-accent" }));
    const q = readQueue(root);
    assert.deepEqual(q.map((e) => e.id), ["snap-hero-color", "note-hero-1"]);
    assert.equal(q[0].before, "#2563ec", "original value kept so the edit still reads from first value to final token");
    assert.equal(q[0].after, "var(--color-accent)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("addEdit drops a snap that returns a property to where it started", () => {
  const root = project();
  try {
    addEdit(root, snap());
    addEdit(root, snap({ before: "var(--color-brand)", after: "#2563ec", token: "--color-brand" }));
    assert.equal(readQueue(root).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("addEdit refuses to grow the queue past its cap", () => {
  const root = project();
  try {
    for (let i = 0; i < 500; i++) addEdit(root, note({ id: `n-${i}` }));
    assert.throws(() => addEdit(root, note({ id: "one-too-many" })), /full/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
