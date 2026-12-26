import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { ConfigError, findConfig, loadConfig, resolveInside } from "./config.js";
import { diffRadius, diffUsages } from "./diff.js";
import { loadGroundTruth } from "./groundTruth.js";
import { locateSource } from "./lensLocate.js";
import { overlayScript } from "./lensOverlay.js";
import { LensQueueError, addEdit, editStatus, readQueue, removeEdit, type QueuedVisualEdit } from "./lensQueue.js";
import { attachSuggestions } from "./suggestFix.js";
import { detectValueKind } from "./valueKind.js";
import { existsSync, readFileSync } from "node:fs";

/**
 * The local Lens server behind `maddox lens`. It lets the browser overlay on your own dev site queue edits into
 * .maddox/lens-edits.json and look up the nearest token. It listens on loopback only, requires a per-run token on every
 * request, only answers the origins you list, makes no network calls and never writes your source files.
 */
export interface LensServerOptions {
  root: string;
  /** Origins of your dev site, e.g. http://localhost:3000. Only these may call the server from a browser. */
  allowedOrigins: string[];
  port?: number;
  token?: string;
  version?: string;
}

export interface LensServer {
  url: string;
  address: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const MAX_BODY = 64 * 1024;
const MAX_FIELD = 2_000;
const HOST = "127.0.0.1";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { ...(payload ? { "content-type": "application/json" } : {}), "cache-control": "no-store", ...headers });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    // Keep draining an oversized body (without storing it) so the 413 reaches the client instead of a reset.
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return reject(new HttpError(413, "Request body is too large."));
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "Body is not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function text(v: unknown, name: string, required = true): string {
  if (typeof v === "string" && v.length <= MAX_FIELD && (v.trim() || !required)) return v;
  if (v === undefined && !required) return "";
  throw new HttpError(400, `"${name}" must be a${required ? " non-empty" : ""} string under ${MAX_FIELD} characters.`);
}

export async function startLensServer(options: LensServerOptions): Promise<LensServer> {
  const root = options.root;
  const token = options.token ?? randomBytes(24).toString("hex");
  const allowed = new Set(options.allowedOrigins);
  let port = options.port ?? 4317;

  function truth() {
    const configPath = findConfig(root);
    if (!configPath) throw new HttpError(500, "No maddox.config.json found for this project.");
    const config = loadConfig(configPath);
    const motion = config.motion && existsSync(config.motion) ? (JSON.parse(readFileSync(config.motion, "utf8")) as Record<string, unknown>) : {};
    return { config, groundTruth: loadGroundTruth(config.theme, motion, config.tokensStudio) };
  }
  const queueRoot = (() => {
    const configPath = findConfig(root);
    return configPath ? dirname(configPath) : root;
  })();

  function guard(req: IncomingMessage, res: ServerResponse): { cors: Record<string, string> } | null {
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) {
      send(res, 403, { error: "Unexpected Host header." });
      return null;
    }
    const origin = req.headers.origin;
    let cors: Record<string, string> = {};
    if (origin !== undefined) {
      if (!allowed.has(origin)) {
        send(res, 403, { error: "Origin not allowed. Pass it with --origin." });
        return null;
      }
      cors = {
        "access-control-allow-origin": origin,
        "access-control-allow-headers": "content-type, x-maddox-token",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        vary: "origin",
      };
    }
    if (req.method === "OPTIONS") {
      send(res, 204, undefined, cors);
      return null;
    }
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    // A <script src> cannot send headers, so the overlay (and only the overlay) may take the token from the query.
    const fromQuery = req.method === "GET" && url.pathname === "/overlay.js" ? url.searchParams.get("token") : null;
    const given = Buffer.from(String(req.headers["x-maddox-token"] ?? fromQuery ?? ""));
    const want = Buffer.from(token);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      send(res, 401, { error: "Missing or wrong x-maddox-token." }, cors);
      return null;
    }
    return { cors };
  }

  async function route(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>) {
    const path = new URL(req.url ?? "/", `http://${HOST}`).pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/health") {
      return send(res, 200, { ok: true, version: options.version ?? "dev", project: truth().config.project }, cors);
    }

    if (method === "GET" && path === "/overlay.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" });
      return res.end(overlayScript(`http://${HOST}:${port}`, token));
    }

    if (method === "POST" && path === "/locate") {
      const body = (await readBody(req)) as Record<string, unknown>;
      const list = (v: unknown, name: string): string[] => {
        if (v === undefined) return [];
        if (!Array.isArray(v) || v.length > 50 || !v.every((x) => typeof x === "string" && x.length <= 200)) {
          throw new HttpError(400, `"${name}" must be a list of short strings.`);
        }
        return v as string[];
      };
      const { config } = truth();
      const candidates = locateSource(config.source, { classes: list(body.classes, "classes"), values: list(body.values, "values") }, config.root);
      return send(res, 200, { candidates }, cors);
    }

    if (method === "GET" && path === "/edits") {
      const edits = readQueue(queueRoot).map((e) => ({ ...e, ...editStatus(queueRoot, e) }));
      return send(res, 200, { total: edits.length, edits }, cors);
    }

    if (method === "POST" && path === "/edits") {
      const body = (await readBody(req)) as Record<string, unknown>;
      const kind = body.kind;
      if (kind !== "token-snap" && kind !== "agent-note") throw new HttpError(400, `"kind" must be "token-snap" or "agent-note".`);
      const file = text(body.file, "file");
      const line = body.line;
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1) throw new HttpError(400, `"line" must be a whole number from 1.`);
      try {
        resolveInside(queueRoot, file);
      } catch (err) {
        if (err instanceof ConfigError) throw new HttpError(400, `"file" must be inside the project.`);
        throw err;
      }
      const elementName = text(body.elementName, "elementName");
      const elementId = text(body.elementId ?? elementName, "elementId");
      const createdAt = new Date().toISOString();
      let edit: QueuedVisualEdit;
      if (kind === "token-snap") {
        const tokenName = text(body.token, "token");
        if (!(tokenName in truth().groundTruth.tokens)) throw new HttpError(400, `"${tokenName}" is not a token in this project.`);
        const property = text(body.property, "property");
        edit = {
          id: `snap-${elementId}-${property}`,
          elementId,
          elementName,
          file,
          line,
          kind,
          property,
          before: text(body.before, "before"),
          after: `var(${tokenName})`,
          token: tokenName,
          createdAt,
        };
      } else {
        const note = text(body.note, "note");
        edit = {
          id: `note-${elementId}-${Date.now().toString(36)}${randomBytes(2).toString("hex")}`,
          elementId,
          elementName,
          file,
          line,
          kind,
          before: "-",
          after: note,
          note,
          createdAt,
        };
      }
      return send(res, 201, addEdit(queueRoot, edit), cors);
    }

    const del = /^\/edits\/([^/]+)$/.exec(path);
    if (method === "DELETE" && del) {
      let id: string;
      try {
        id = decodeURIComponent(del[1]);
      } catch {
        throw new HttpError(400, "Bad id.");
      }
      if (!removeEdit(queueRoot, id)) throw new HttpError(404, "No such edit.");
      return send(res, 204, undefined, cors);
    }

    if (method === "POST" && path === "/lookup") {
      const body = (await readBody(req)) as Record<string, unknown>;
      const value = text(body.value, "value").trim();
      const kind =
        body.kind === "color" || body.kind === "font-size" || body.kind === "spacing" || body.kind === "motion" || body.kind === "radius"
          ? body.kind
          : detectValueKind(value);
      const role = body.role === "bg" || body.role === "text" || body.role === "border" ? body.role : undefined;
      const { groundTruth } = truth();
      if (kind === "radius") {
        const radius = diffRadius(value, groundTruth.tokens);
        const nearest = radius.nearestToken;
        return send(
          res,
          200,
          {
            value,
            kind,
            severity: radius.severity,
            matched: radius.severity === "match",
            ...(nearest ? { nearestToken: nearest, nearestValue: groundTruth.tokens[nearest] } : {}),
            ...(nearest && (radius.severity === "match" || radius.severity === "near-miss") ? { suggestion: `var(${nearest})` } : {}),
          },
          cors
        );
      }
      const [finding] = diffUsages([{ file: "<lookup>", line: 1, kind, rawValue: value, ...(role ? { role } : {}) }], groundTruth);
      if (finding) attachSuggestions([finding]);
      const nearest = finding?.nearestToken;
      return send(
        res,
        200,
        {
          value,
          kind,
          severity: finding?.severity ?? "unrecognized",
          matched: finding?.severity === "match",
          ...(nearest ? { nearestToken: nearest } : {}),
          ...(nearest !== undefined
            ? { nearestValue: groundTruth.tokens[nearest] ?? groundTruth.motion.find((m) => m.path === nearest)?.value }
            : {}),
          ...(finding?.suggestion ? { suggestion: finding.suggestion } : {}),
        },
        cors
      );
    }

    throw new HttpError(404, "Not found.");
  }

  const server: Server = createServer((req, res) => {
    const ok = guard(req, res);
    if (!ok) return;
    route(req, res, ok.cors).catch((err: unknown) => {
      if (res.headersSent) return;
      if (err instanceof HttpError) return send(res, err.status, { error: err.message }, ok.cors);
      if (err instanceof LensQueueError || err instanceof ConfigError) return send(res, 400, { error: err.message }, ok.cors);
      send(res, 500, { error: "Internal error." }, ok.cors);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4317, HOST, () => resolve());
  });
  const addr = server.address();
  if (addr && typeof addr === "object") port = addr.port;

  return {
    url: `http://${HOST}:${port}`,
    address: HOST,
    port,
    token,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
