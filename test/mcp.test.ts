import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMaddoxMcpServer } from "../src/mcp.js";

function makeTempProject() {
  const root = mkdtempSync(join(tmpdir(), "maddox-mcp-"));
  mkdirSync(join(root, "src", "components"), { recursive: true });
  writeFileSync(
    join(root, "theme.css"),
    `@theme {
  --color-bg-surface: #0a0a0b;
  --color-text-primary: #f0f0f2;
  --color-brand-mint: #2ee6b8;
  --text-sm: 14px;
  --spacing-4: 16px;
  --spacing-5: 20px;
}
`
  );
  writeFileSync(
    join(root, "motion.json"),
    JSON.stringify({ fast: { duration: 0.15 }, normal: { duration: 0.25 } })
  );
  writeFileSync(
    join(root, "maddox.config.json"),
    JSON.stringify({
      project: "sample-app",
      theme: "theme.css",
      source: "src",
      motion: "motion.json",
    })
  );
  writeFileSync(
    join(root, "src", "components", "Button.tsx"),
    `export function Button() {
  return <button className="bg-[#2ee5b7] p-[19px] text-[15px]">Save</button>;
}
`
  );
  writeFileSync(
    join(root, "src", "components", "Clean.tsx"),
    `export function Clean() {
  return <div style={{ color: "var(--color-text-primary)" }}>OK</div>;
}
`
  );
  writeFileSync(
    join(root, "src", "components", "Button.test.tsx"),
    `export const fixture = "#123456";\n`
  );
  return root;
}

async function connectPair(
  rootDir: string,
  options: { clientRoots?: string[] } = {}
) {
  const server = createMaddoxMcpServer({ rootDir, version: "0.12.0" });
  const client = new Client(
    { name: "maddox-test-client", version: "1.0.0" },
    options.clientRoots ? { capabilities: { roots: {} } } : undefined
  );

  if (options.clientRoots) {
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: options.clientRoots!.map((p) => ({
        uri: pathToFileURL(p).href,
        name: "workspace",
      })),
    }));
  }

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    server,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

test("lists the six local, closed-world tools; only resolve_visual_edit is not read-only, and it is never destructive", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const { tools } = await pair.client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "check_code",
      "find_token",
      "get_design_tokens",
      "list_visual_edits",
      "resolve_visual_edit",
      "scan_project",
    ]);
    for (const tool of tools) {
      const writes = tool.name === "resolve_visual_edit";
      assert.equal(tool.annotations?.readOnlyHint, !writes, `${tool.name} readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must not be destructive`);
      assert.equal(tool.annotations?.openWorldHint, false, `${tool.name} must be closed-world`);
    }
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function queueEdits(root: string, edits: unknown[]) {
  mkdirSync(join(root, ".maddox"), { recursive: true });
  writeFileSync(join(root, ".maddox", "lens-edits.json"), JSON.stringify({ version: 1, edits }));
}

const snapEdit = {
  id: "snap-button-bg",
  elementId: "button",
  elementName: "Save button",
  file: "src/components/Button.tsx",
  line: 2,
  kind: "token-snap",
  property: "background",
  before: "#2ee5b7",
  after: "var(--color-brand-mint)",
  token: "--color-brand-mint",
  createdAt: "2026-12-21T10:00:00.000Z",
};
const noteEdit = {
  id: "note-button-1",
  elementId: "button",
  elementName: "Save button",
  file: "src/components/Button.tsx",
  line: 2,
  kind: "agent-note",
  before: "-",
  after: "Make the label clearer",
  note: "Make the label clearer",
  createdAt: "2026-12-21T10:01:00.000Z",
};

test("list_visual_edits returns the queue with a live status for each edit", async () => {
  const root = makeTempProject();
  queueEdits(root, [snapEdit, noteEdit]);
  const pair = await connectPair(root);
  try {
    const res = await pair.client.callTool({ name: "list_visual_edits", arguments: {} });
    assert.notEqual(res.isError, true);
    const sc = res.structuredContent as { total: number; edits: { id: string; status: string }[] };
    assert.equal(sc.total, 2);
    assert.deepEqual(sc.edits.map((e) => [e.id, e.status]), [["snap-button-bg", "pending"], ["note-button-1", "open"]]);
    const text = (res.content as { text: string }[])[0].text;
    assert.match(text, /src\/components\/Button\.tsx:2/);
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("list_visual_edits says so when there is no queue, and reports a broken queue as an error", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const empty = await pair.client.callTool({ name: "list_visual_edits", arguments: {} });
    assert.notEqual(empty.isError, true);
    assert.match((empty.content as { text: string }[])[0].text, /No queued visual edits/);
    mkdirSync(join(root, ".maddox"), { recursive: true });
    writeFileSync(join(root, ".maddox", "lens-edits.json"), "{ nope");
    const broken = await pair.client.callTool({ name: "list_visual_edits", arguments: {} });
    assert.equal(broken.isError, true);
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolve_visual_edit refuses a snap that is still pending and leaves the queue and source untouched", async () => {
  const root = makeTempProject();
  queueEdits(root, [snapEdit]);
  const before = readFileSync(join(root, "src/components/Button.tsx"), "utf8");
  const pair = await connectPair(root);
  try {
    const res = await pair.client.callTool({ name: "resolve_visual_edit", arguments: { id: "snap-button-bg" } });
    const sc = res.structuredContent as { resolved: boolean; status: string };
    assert.equal(sc.resolved, false);
    assert.equal(sc.status, "pending");
    assert.equal(JSON.parse(readFileSync(join(root, ".maddox/lens-edits.json"), "utf8")).edits.length, 1);
    assert.equal(readFileSync(join(root, "src/components/Button.tsx"), "utf8"), before);
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolve_visual_edit clears a snap once the source uses the token, and a note on request", async () => {
  const root = makeTempProject();
  queueEdits(root, [snapEdit, noteEdit]);
  writeFileSync(
    join(root, "src/components/Button.tsx"),
    `export function Button() {\n  return <button className="bg-brand-mint">Save</button>;\n}\n`
  );
  const pair = await connectPair(root);
  try {
    const snap = await pair.client.callTool({ name: "resolve_visual_edit", arguments: { id: "snap-button-bg" } });
    assert.equal((snap.structuredContent as { resolved: boolean }).resolved, true);
    const note = await pair.client.callTool({ name: "resolve_visual_edit", arguments: { id: "note-button-1" } });
    assert.equal((note.structuredContent as { resolved: boolean }).resolved, true);
    assert.equal(JSON.parse(readFileSync(join(root, ".maddox/lens-edits.json"), "utf8")).edits.length, 0);
    const missing = await pair.client.callTool({ name: "resolve_visual_edit", arguments: { id: "nope" } });
    assert.equal(missing.isError, true);
    const noId = await pair.client.callTool({ name: "resolve_visual_edit", arguments: {} });
    assert.equal(noId.isError, true);
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("get_design_tokens returns tokens, filters by kind, and respects limit cap", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const all = await pair.client.callTool({ name: "get_design_tokens", arguments: {} });
    const allData = all.structuredContent as { total: number; tokens: { name: string; kind: string }[] };
    assert.equal(all.isError, undefined);
    assert.ok(allData.total >= 7);
    assert.ok(allData.tokens.some((t) => t.name === "--color-brand-mint" && t.kind === "color"));
    assert.ok(allData.tokens.some((t) => t.name === "fast.duration" && t.kind === "motion"));

    const colors = await pair.client.callTool({ name: "get_design_tokens", arguments: { kind: "color", limit: 2 } });
    const colorData = colors.structuredContent as { total: number; truncated: number; tokens: { kind: string }[] };
    assert.equal(colorData.tokens.length, 2);
    assert.equal(colorData.truncated, colorData.total - 2);
    assert.ok(colorData.tokens.every((t) => t.kind === "color"));
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("find_token resolves exact matches, near-misses, and unrecognized values", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const exact = await pair.client.callTool({ name: "find_token", arguments: { value: "#2ee6b8" } });
    const exactData = exact.structuredContent as { matched: boolean; nearestToken: string };
    assert.equal(exactData.matched, true);
    assert.equal(exactData.nearestToken, "--color-brand-mint");

    const near = await pair.client.callTool({
      name: "find_token",
      arguments: { value: "#2ee5b7", kind: "color", role: "bg" },
    });
    const nearData = near.structuredContent as { severity: string; nearestToken: string; suggestion?: string };
    assert.equal(nearData.severity, "near-miss");
    assert.equal(nearData.nearestToken, "--color-brand-mint");
    assert.ok(nearData.suggestion);

    const far = await pair.client.callTool({ name: "find_token", arguments: { value: "#ff00ff", kind: "color" } });
    const farData = far.structuredContent as { severity: string };
    assert.equal(farData.severity, "unrecognized");
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("check_code checks disk files, proposed content, skips tests, and confines paths", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const disk = await pair.client.callTool({
      name: "check_code",
      arguments: { file: "src/components/Button.tsx" },
    });
    const diskData = disk.structuredContent as { status: string; totalDrift: number; findings: { kind: string }[] };
    assert.equal(diskData.status, "checked");
    assert.ok(diskData.totalDrift >= 2);

    const proposedClean = await pair.client.callTool({
      name: "check_code",
      arguments: {
        file: "src/components/Button.tsx",
        content: `export const Button = () => <button style={{ color: "var(--color-brand-mint)" }}>Save</button>;`,
      },
    });
    const cleanData = proposedClean.structuredContent as { status: string; totalDrift: number };
    assert.equal(cleanData.status, "checked");
    assert.equal(cleanData.totalDrift, 0);

    const skipped = await pair.client.callTool({
      name: "check_code",
      arguments: { file: "src/components/Button.test.tsx" },
    });
    const skippedData = skipped.structuredContent as { status: string };
    assert.equal(skippedData.status, "skipped");

    const escaped = await pair.client.callTool({
      name: "check_code",
      arguments: { file: "../../etc/passwd" },
    });
    assert.equal(escaped.isError, true);

    const oversized = await pair.client.callTool({
      name: "check_code",
      arguments: { file: "src/components/Button.tsx", content: "a".repeat(1_000_050) },
    });
    assert.equal(oversized.isError, true);
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan_project returns local score, counts, scoped paths, and blocks root escape", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const full = await pair.client.callTool({ name: "scan_project", arguments: {} });
    const fullData = full.structuredContent as {
      label: string;
      project: string;
      score: number;
      filesScanned: number;
      totalDrift: number;
      counts: { match: number; nearMiss: number; unrecognized: number; missing: number };
    };
    assert.equal(fullData.label, "local");
    assert.equal(fullData.project, "sample-app");
    assert.equal(fullData.filesScanned, 2); // Button.tsx + Clean.tsx (Button.test.tsx skipped)
    assert.ok(fullData.score >= 0 && fullData.score < 100);
    assert.ok(fullData.totalDrift >= 2);

    const scoped = await pair.client.callTool({
      name: "scan_project",
      arguments: { paths: ["src/components/Clean.tsx"] },
    });
    const scopedData = scoped.structuredContent as { filesScanned: number; totalDrift: number; score: number };
    assert.equal(scopedData.filesScanned, 1);
    assert.equal(scopedData.totalDrift, 0);
    assert.equal(scopedData.score, 100);

    const escape = await pair.client.callTool({
      name: "scan_project",
      arguments: { paths: ["../"] },
    });
    assert.equal(escape.isError, true);
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("refreshes cached ground truth when theme.css changes on disk", async () => {
  const root = makeTempProject();
  const pair = await connectPair(root);
  try {
    const before = await pair.client.callTool({ name: "find_token", arguments: { value: "#3366ff", kind: "color" } });
    assert.equal((before.structuredContent as { matched: boolean }).matched, false);

    const themePath = join(root, "theme.css");
    writeFileSync(
      themePath,
      `@theme {\n  --color-brand-blue: #3366ff;\n}\n`
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(themePath, future, future);

    const after = await pair.client.callTool({ name: "find_token", arguments: { value: "#3366ff", kind: "color" } });
    const afterData = after.structuredContent as { matched: boolean; nearestToken: string };
    assert.equal(afterData.matched, true);
    assert.equal(afterData.nearestToken, "--color-brand-blue");
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("prefers MCP client roots over fallback rootDir and handles missing config gracefully", async () => {
  const projectRoot = makeTempProject();
  const emptyRoot = mkdtempSync(join(tmpdir(), "maddox-empty-"));
  mkdirSync(join(emptyRoot, ".git")); // stop findConfig walk at emptyRoot

  const pairWithRoots = await connectPair(emptyRoot, { clientRoots: [projectRoot] });
  const pairNoConfig = await connectPair(emptyRoot);
  try {
    const res = await pairWithRoots.client.callTool({ name: "get_design_tokens", arguments: {} });
    assert.equal(res.isError, undefined);
    assert.equal((res.structuredContent as { project: string }).project, "sample-app");

    const missing = await pairNoConfig.client.callTool({ name: "get_design_tokens", arguments: {} });
    assert.equal(missing.isError, true);
  } finally {
    await pairWithRoots.close();
    await pairNoConfig.close();
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test("check_code and scan_project say when a finding is a Tailwind default colour", async () => {
  const root = makeTempProject();
  writeFileSync(
    join(root, "maddox.config.json"),
    JSON.stringify({ project: "sample-app", theme: "theme.css", source: "src", tailwindDefaults: "flag" })
  );
  writeFileSync(join(root, "src", "components", "Tw.tsx"), `export const T = () => <i className="bg-fuchsia-500" />;\n`);
  const pair = await connectPair(root);
  try {
    for (const call of [
      { name: "check_code", arguments: { file: "src/components/Tw.tsx" } },
      { name: "scan_project", arguments: {} },
    ]) {
      const res = (await pair.client.callTool(call)) as unknown as {
        content: { text: string }[];
        structuredContent: { findings: { value: string; origin?: string; defaultToken?: string }[] };
      };
      const found = res.structuredContent.findings.find((f) => f.value === "bg-fuchsia-500");
      assert.equal(found?.origin, "tailwind-default", call.name);
      assert.equal(found?.defaultToken, "--color-fuchsia-500", call.name);
      assert.match(res.content[0].text, /bg-fuchsia-500 -> unrecognized \(Tailwind default colour, not in your theme\)/, call.name);
    }
  } finally {
    await pair.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a server created without a version reports the package version", async () => {
  const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version: string }).version;
  const server = createMaddoxMcpServer();
  const client = new Client({ name: "version-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    assert.equal(client.getServerVersion()?.version, packageVersion);
  } finally {
    await client.close();
    await server.close();
  }
});

test("the server's own instructions carry the same firm rule, for clients that never read a rules file", async () => {
  const root = makeTempProject();
  const { client, close } = await connectPair(root);
  try {
    const text = client.getInstructions() ?? "";
    assert.match(text, /Do not write raw hex colou?rs/i);
    assert.match(text, /nearest token/i);
    assert.match(text, /maddox-ignore/);
    assert.match(text, /do not add size or spacing tokens/i); // sizes go to the nearest step, new tokens are for colours
    assert.match(text, /add a named token/i);
  } finally {
    await close();
    rmSync(root, { recursive: true, force: true });
  }
});
