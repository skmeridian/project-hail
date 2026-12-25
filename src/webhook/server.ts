import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Clock, Logger } from "../core/types.js";
import { healthResponse, readyResponse } from "./health.js";
import type { HealthMonitor } from "./health.js";
import { errorName, jsonResponse } from "./respond.js";
import type { HandleWebhook, WebhookResponse } from "./types.js";

/** What the `node:http` adapter is built from. */
export interface WebhookServerDeps {
  /** The framework-free handler; every webhook decision is made there, none here. */
  readonly handle: HandleWebhook;
  readonly health: HealthMonitor;
  readonly log: Logger;
  readonly clock: Clock;
  /** Reading stops, and the request is answered 413, once a body exceeds this. */
  readonly maxBodyBytes: number;
  /** Longest time a client may take to send a whole request. Defaults to 30 seconds. */
  readonly requestTimeoutMs?: number;
  /** Connections open at once; a further one is dropped. With the body cap this bounds the memory. Default: no limit. */
  readonly maxConnections?: number;
}

/** Where to listen. Port 0 asks the operating system for a free port. */
export interface ListenOptions {
  readonly port: number;
  readonly host: string;
}

/** A running (or startable) webhook server. */
export interface WebhookServer {
  /** Starts listening and the background health probe. Resolves with the bound port. */
  listen(options: ListenOptions): Promise<{ readonly port: number }>;
  /**
   * Graceful shutdown: stop accepting, report not-ready, let requests in
   * flight finish, and cut whatever is still open after `graceMs`. Resolves
   * when every connection is closed. The sender of
   * a delivery cut off here gets no success, so it knows that it failed.
   */
  close(graceMs: number): Promise<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const HEALTH_PATH = "/health";
const READY_PATH = "/ready";

/**
 * Creates the `node:http` adapter around a {@link HandleWebhook}.
 *
 * It only converts: it reads the raw body under a size cap, hands the bytes
 * to the handler untouched and writes the handler's response. `GET /health`
 * and `GET /ready` are answered from the health monitor's memory and never
 * wait on the database. No response carries an error message or a stack trace.
 */
export function createWebhookServer(deps: WebhookServerDeps): WebhookServer {
  let draining = false;

  const respond = async (req: IncomingMessage): Promise<WebhookResponse> => {
    const method = req.method ?? "GET";
    const path = pathOf(req.url ?? "/");
    if (path === HEALTH_PATH || path === READY_PATH) {
      if (method !== "GET" && method !== "HEAD") {
        return jsonResponse(405, { status: "rejected", reason: "method_not_allowed" }, ALLOW_READ);
      }
      const snapshot = deps.health.snapshot();
      return path === HEALTH_PATH ? healthResponse(snapshot) : readyResponse(snapshot, draining);
    }
    const body = await readBody(req, deps.maxBodyBytes);
    if (body === "too-large") {
      deps.log.event("webhook.rejected", { status: 413, reason: "body_too_large" });
      return jsonResponse(413, { status: "rejected", reason: "body_too_large" }, CLOSE);
    }
    if (body === "aborted") return jsonResponse(400, { status: "rejected", reason: "aborted" });
    return deps.handle({ method, path, headers: headersOf(req), rawBody: body });
  };

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let response: WebhookResponse;
    try {
      response = await respond(req);
    } catch (error) {
      deps.log.event("webhook.error", { error: errorName(error) });
      response = jsonResponse(500, { status: "error" });
    }
    write(req, res, response, draining);
  };

  const server = createServer((req, res) => {
    void serve(req, res);
  });
  server.requestTimeout = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  server.headersTimeout = Math.min(server.headersTimeout, server.requestTimeout);
  if (deps.maxConnections !== undefined) server.maxConnections = deps.maxConnections;

  return {
    listen: ({ port, host }) =>
      new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          reject(error);
        };
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          const address = server.address();
          const bound = typeof address === "object" && address !== null ? address.port : port;
          deps.health.start();
          deps.log.event("server.listening", { port: bound });
          resolve({ port: bound });
        });
      }),
    close: (graceMs) =>
      new Promise((resolve) => {
        draining = true;
        deps.log.event("server.draining", { graceMs });
        const force = deps.clock.setTimer(() => {
          deps.log.event("server.drain_timeout");
          server.closeAllConnections();
        }, graceMs);
        server.close(() => {
          force.cancel();
          deps.health.stop();
          deps.log.event("server.closed");
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}

const ALLOW_READ = { allow: "GET, HEAD" } as const;
const CLOSE = { connection: "close" } as const;

/** The path without its query string. Never parsed as a URL: the host header is untrusted. */
function pathOf(url: string): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

/** Node lower-cases header names; a repeated header arrives as an array and is joined. */
function headersOf(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

/**
 * Reads the body as raw bytes, giving up as soon as it is known to exceed the
 * cap: from the declared length when there is one, otherwise from the bytes
 * counted so far. At most `maxBytes` plus one chunk is ever held.
 */
function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array | "too-large" | "aborted"> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) return Promise.resolve("too-large");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const done = (result: Uint8Array | "too-large" | "aborted"): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAbort);
      req.off("close", onAbort);
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        done("too-large");
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      done(new Uint8Array(Buffer.concat(chunks, total)));
    };
    const onAbort = (): void => {
      done("aborted");
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onAbort);
    req.once("close", onAbort);
  });
}

/**
 * Writes a response. When the body was not read to its end (too large) or the
 * server is draining, the connection is closed afterwards so an unread body
 * or a kept-alive socket cannot hold the server open.
 */
function write(
  req: IncomingMessage,
  res: ServerResponse,
  response: WebhookResponse,
  draining: boolean,
): void {
  if (res.destroyed || res.headersSent) return;
  const body = Buffer.from(response.body, "utf8");
  const closing = draining || response.headers["connection"] === "close" || !req.complete;
  res.writeHead(response.status, {
    ...response.headers,
    "content-length": String(body.byteLength),
    ...(closing ? CLOSE : {}),
  });
  res.end(req.method === "HEAD" ? undefined : body, () => {
    if (!req.complete) req.destroy();
  });
}
