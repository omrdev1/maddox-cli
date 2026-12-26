import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLensServer } from "../src/lensServer.js";

const ORIGIN = "http://localhost:3000";

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "maddox-lens-srv-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "theme.css"), `@theme {\n  --color-brand: #2563eb;\n  --color-text: #111111;\n  --spacing-4: 16px;\n  --text-sm: 14px;\n}\n`);
  writeFileSync(join(root, "maddox.config.json"), JSON.stringify({ project: "demo", theme: "theme.css", source: "src" }));
  writeFileSync(join(root, "src/Hero.tsx"), `export const A = 1;\n\nconst s = { color: "#2563ec" };\n`);
  return root;
}

async function boot(root: string) {
  const srv = await startLensServer({ root, allowedOrigins: [ORIGIN], port: 0, version: "test" });
  const call = (path: string, init: RequestInit & { token?: string | null; origin?: string | null } = {}) => {
    const { token = srv.token, origin = ORIGIN, ...rest } = init;
    const headers: Record<string, string> = { "content-type": "application/json", ...(rest.headers as Record<string, string>) };
    if (token) headers["x-maddox-token"] = token;
    if (origin) headers.origin = origin;
    return fetch(`${srv.url}${path}`, { ...rest, headers });
  };
  return { srv, call };
}

const snapBody = { kind: "token-snap", elementName: "Hero", file: "src/Hero.tsx", line: 3, property: "color", before: "#2563ec", token: "--color-brand" };

test("binds to loopback only and reports its url and token", async () => {
  const root = project();
  const { srv } = await boot(root);
  try {
    assert.equal(srv.address, "127.0.0.1");
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(srv.token.length >= 32);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a missing or wrong token", async () => {
  const root = project();
  const { call, srv } = await boot(root);
  try {
    assert.equal((await call("/edits", { token: null })).status, 401);
    assert.equal((await call("/edits", { token: "x".repeat(srv.token.length) })).status, 401);
    assert.equal((await call("/edits")).status, 200);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects an origin that is not allowed, and a Host header that is not loopback", async () => {
  const root = project();
  const { call, srv } = await boot(root);
  try {
    assert.equal((await call("/edits", { origin: "https://evil.example" })).status, 403);
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(srv.url);
      const req = request({ host: u.hostname, port: u.port, path: "/health", headers: { host: "evil.example", "x-maddox-token": srv.token } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("answers a CORS preflight only for an allowed origin", async () => {
  const root = project();
  const { srv } = await boot(root);
  try {
    const ok = await fetch(`${srv.url}/edits`, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "POST" } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get("access-control-allow-origin"), ORIGIN);
    const bad = await fetch(`${srv.url}/edits`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("POST /edits queues a snap, GET lists it, DELETE removes it, and only the queue file is written", async () => {
  const root = project();
  const heroBefore = readFileSync(join(root, "src/Hero.tsx"), "utf8");
  const { call, srv } = await boot(root);
  try {
    const created = await call("/edits", { method: "POST", body: JSON.stringify(snapBody) });
    assert.equal(created.status, 201);
    const edit = (await created.json()) as { id: string; after: string; before: string };
    assert.equal(edit.after, "var(--color-brand)");
    assert.equal(edit.before, "#2563ec");
    const list = (await (await call("/edits")).json()) as { edits: { id: string; status: string }[] };
    assert.deepEqual(list.edits.map((e) => [e.id, e.status]), [[edit.id, "pending"]]);
    assert.equal((await call(`/edits/${encodeURIComponent(edit.id)}`, { method: "DELETE" })).status, 204);
    assert.equal(((await (await call("/edits")).json()) as { edits: unknown[] }).edits.length, 0);
    assert.equal(readFileSync(join(root, "src/Hero.tsx"), "utf8"), heroBefore);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("POST /edits queues a note, and refuses bad input without touching the queue", async () => {
  const root = project();
  const { call, srv } = await boot(root);
  try {
    const note = await call("/edits", { method: "POST", body: JSON.stringify({ kind: "agent-note", elementName: "Hero", file: "src/Hero.tsx", line: 3, note: "Calmer please" }) });
    assert.equal(note.status, 201);
    const bad = [
      { ...snapBody, token: "--color-nope" },
      { ...snapBody, file: "../outside.tsx" },
      { ...snapBody, line: 0 },
      { kind: "agent-note", elementName: "Hero", file: "src/Hero.tsx", line: 3, note: "" },
      { kind: "delete-everything" },
    ];
    for (const body of bad) {
      assert.equal((await call("/edits", { method: "POST", body: JSON.stringify(body) })).status, 400, JSON.stringify(body));
    }
    assert.equal((await call("/edits", { method: "POST", body: "{ nope" })).status, 400);
    assert.equal(((await (await call("/edits")).json()) as { edits: unknown[] }).edits.length, 1);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("POST /lookup returns the nearest token for a value", async () => {
  const root = project();
  const { call, srv } = await boot(root);
  try {
    const res = await call("/lookup", { method: "POST", body: JSON.stringify({ value: "#2563ec" }) });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { kind: string; nearestToken: string; matched: boolean };
    assert.equal(body.kind, "color");
    assert.equal(body.nearestToken, "--color-brand");
    assert.equal(body.matched, false);
    const exact = (await (await call("/lookup", { method: "POST", body: JSON.stringify({ value: "16px" }) })).json()) as { matched: boolean; nearestToken: string };
    assert.deepEqual([exact.matched, exact.nearestToken], [true, "--spacing-4"]);
    assert.equal((await call("/lookup", { method: "POST", body: JSON.stringify({}) })).status, 400);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("oversized bodies and unknown routes are refused", async () => {
  const root = project();
  const { call, srv } = await boot(root);
  try {
    assert.equal((await call("/edits", { method: "POST", body: JSON.stringify({ note: "x".repeat(100_000) }) })).status, 413);
    assert.equal((await call("/nope")).status, 404);
    assert.equal((await call("/health")).status, 200);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("POST /locate returns candidates with their confidence", async () => {
  const root = project();
  writeFileSync(join(root, "src/Btn.tsx"), `export const b = <button className="save px-4">Save</button>; // #2563ec\n`);
  const { call, srv } = await boot(root);
  try {
    const res = await call("/locate", { method: "POST", body: JSON.stringify({ classes: ["save", "px-4"], values: ["rgb(37, 99, 236)"] }) });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { candidates: { file: string; line: number; confidence: string; literal: string }[] };
    assert.deepEqual([body.candidates[0].file, body.candidates[0].line, body.candidates[0].confidence, body.candidates[0].literal], ["src/Btn.tsx", 1, "classes", "#2563ec"]);
    assert.equal((await call("/locate", { method: "POST", body: JSON.stringify({ classes: "nope" }) })).status, 400);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("GET /overlay.js serves the overlay only with the token in the query, as JavaScript", async () => {
  const root = project();
  const { srv } = await boot(root);
  try {
    assert.equal((await fetch(`${srv.url}/overlay.js`)).status, 401);
    assert.equal((await fetch(`${srv.url}/overlay.js?token=wrong`)).status, 401);
    const ok = await fetch(`${srv.url}/overlay.js?token=${srv.token}`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") ?? "", /javascript/);
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    const js = await ok.text();
    assert.ok(js.includes(srv.url) && js.includes(srv.token), "the overlay is wired to this server");
    new Function(js); // parses as JavaScript
    assert.ok(js.includes(String.raw`/rgba?\(([^)]+)\)/`), "the page-colour regex keeps its escapes inside the template");
    // the query token opens only the overlay, never the API
    assert.equal((await fetch(`${srv.url}/edits?token=${srv.token}`)).status, 401);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a radius lookup matches a radius token, not a spacing token of the same size", async () => {
  const root = mkdtempSync(join(tmpdir(), "maddox-lens-radius-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "theme.css"),
    `@theme {\n  --color-brand: #2563eb;\n  --spacing-2: 8px;\n  --radius-md: 8px;\n  --text-sm: 14px;\n}\n`
  );
  writeFileSync(join(root, "maddox.config.json"), JSON.stringify({ project: "demo", theme: "theme.css", source: "src" }));
  writeFileSync(join(root, "src/Hero.tsx"), `export const A = 1;\n`);
  const { srv, call } = await boot(root);
  try {
    const radius = await call("/lookup", { method: "POST", body: JSON.stringify({ value: "8px", kind: "radius" }) });
    assert.equal(radius.status, 200);
    const radiusBody = (await radius.json()) as { kind: string; matched: boolean; nearestToken?: string };
    assert.equal(radiusBody.kind, "radius");
    assert.equal(radiusBody.matched, true);
    assert.equal(radiusBody.nearestToken, "--radius-md");

    const near = await call("/lookup", { method: "POST", body: JSON.stringify({ value: "10px", kind: "radius" }) });
    const nearBody = (await near.json()) as { nearestToken?: string; severity: string };
    assert.equal(nearBody.severity, "near-miss");
    assert.equal(nearBody.nearestToken, "--radius-md");

    const spacing = await call("/lookup", { method: "POST", body: JSON.stringify({ value: "8px", kind: "spacing" }) });
    const spacingBody = (await spacing.json()) as { nearestToken?: string };
    assert.equal(spacingBody.nearestToken, "--spacing-2");

    const corners = await call("/lookup", { method: "POST", body: JSON.stringify({ value: "8px 8px 8px 8px", kind: "radius" }) });
    const cornersBody = (await corners.json()) as { nearestToken?: string; matched: boolean };
    assert.equal(cornersBody.matched, true);
    assert.equal(cornersBody.nearestToken, "--radius-md");

    const pill = await call("/lookup", { method: "POST", body: JSON.stringify({ value: "50%", kind: "radius" }) });
    const pillBody = (await pill.json()) as { nearestToken?: string; severity: string };
    assert.equal(pillBody.severity, "unrecognized");
    assert.equal(pillBody.nearestToken, undefined);

    const overlay = await call("/overlay.js");
    const js = await overlay.text();
    assert.match(js, /border-radius", label: "Radius", kind: "radius"/);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});
