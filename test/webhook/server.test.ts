import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";

import type { Clock } from "../../src/core/types.js";
import { createWebhookHandler } from "../../src/webhook/handler.js";
import type { DatabaseState, HealthMonitor } from "../../src/webhook/health.js";
import { createWebhookServer } from "../../src/webhook/server.js";
import type { WebhookServer } from "../../src/webhook/server.js";
import type { HandleWebhook, WebhookRequest } from "../../src/webhook/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryProcessedEventStore } from "../fakes/processedEventStore.js";
import {
  FAKE_SIGNATURE_HEADER,
  FakeIngestStore,
  FakeWebhookSource,
  bodyOf,
  flush,
  realClock,
} from "./support.js";

const HOST = "127.0.0.1";
const BODY = '{"delivery":"d-1","pr":7}';

class StubHealth implements HealthMonitor {
  database: DatabaseState = "up";
  started = 0;
  stopped = 0;
  start(): void {
    this.started += 1;
  }
  stop(): void {
    this.stopped += 1;
  }
  snapshot() {
    return { database: this.database, checkedAt: null };
  }
}

interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

interface SendOptions {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array | string;
  /** Sent without a content-length, so the server cannot know the size up front. */
  readonly chunked?: boolean;
}

function send(port: number, path: string, options: SendOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: HOST, port, path, method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined && options.chunked === true) req.write(options.body);
    req.end(options.chunked === true ? undefined : options.body);
  });
}

interface Running {
  readonly server: WebhookServer;
  readonly port: number;
  readonly health: StubHealth;
  readonly log: MemoryLogger;
}

async function start(
  handle: HandleWebhook,
  maxBodyBytes = 1024,
  clock: Clock = realClock,
): Promise<Running> {
  const health = new StubHealth();
  const log = new MemoryLogger();
  const server = createWebhookServer({ handle, health, log, clock, maxBodyBytes });
  const { port } = await server.listen({ port: 0, host: HOST });
  return { server, port, health, log };
}

function recording(status = 202): { handle: HandleWebhook; seen: WebhookRequest[] } {
  const seen: WebhookRequest[] = [];
  return {
    seen,
    handle: (request) => {
      seen.push(request);
      return Promise.resolve({ status, headers: { "x-from": "handler" }, body: '{"status":"x"}' });
    },
  };
}

describe("createWebhookServer", () => {
  it("hands the handler the raw bytes, lower-case headers and the path without a query", async () => {
    const { handle, seen } = recording();
    const { server, port } = await start(handle);
    try {
      const raw = Buffer.from([0x7b, 0x22, 0xff, 0x00, 0x0d, 0x0a, 0x7d]);
      const reply = await send(port, "/webhook/github?token=ignored", {
        method: "POST",
        headers: { "X-Fake-Signature": "valid" },
        body: raw,
      });
      assert.equal(reply.status, 202);
      assert.equal(reply.headers["x-from"], "handler");
      assert.equal(reply.body, '{"status":"x"}');
      const request = seen[0];
      assert.ok(request);
      assert.equal(request.method, "POST");
      assert.equal(request.path, "/webhook/github");
      assert.equal(request.headers[FAKE_SIGNATURE_HEADER], "valid");
      assert.deepEqual(Buffer.from(request.rawBody), raw);
    } finally {
      await server.close(1000);
    }
  });

  it("serves a real delivery end to end through the framework-free handler", async () => {
    const store = new FakeIngestStore();
    const source = new FakeWebhookSource("github");
    const handle = createWebhookHandler({
      serves: () => true,
      sourceFor: (id) => (id === "github" ? source : undefined),
      store,
      processedEvents: new MemoryProcessedEventStore(),
      log: new MemoryLogger(),
      clock: realClock,
      maxBodyBytes: 1024,
    });
    const { server, port } = await start(handle);
    try {
      const signed = { method: "POST", headers: { [FAKE_SIGNATURE_HEADER]: "valid" }, body: BODY };
      assert.equal((await send(port, "/webhook/github", signed)).status, 202);
      assert.equal((await send(port, "/webhook/github", signed)).status, 200);
      const unsigned = await send(port, "/webhook/github", { method: "POST", body: BODY });
      assert.equal(unsigned.status, 401);
      assert.equal(source.parsed.length, 2);
      assert.equal(store.recorded.size, 1);
    } finally {
      await server.close(1000);
    }
  });

  it("rejects an oversized body with 413 without calling the handler", async () => {
    const { handle, seen } = recording();
    const { server, port } = await start(handle, 32);
    try {
      const big = "x".repeat(4096);
      const declared = await send(port, "/webhook/github", { method: "POST", body: big });
      assert.equal(declared.status, 413);
      assert.deepEqual(bodyOf(declared), { status: "rejected", reason: "body_too_large" });
      assert.equal(declared.headers["connection"], "close");
      const streamed = await send(port, "/webhook/github", {
        method: "POST",
        body: big,
        chunked: true,
      });
      assert.equal(streamed.status, 413);
      assert.equal(seen.length, 0);
    } finally {
      await server.close(1000);
    }
  });

  it("answers /health and /ready from memory without calling the handler", async () => {
    const { handle, seen } = recording();
    const { server, port, health } = await start(handle);
    try {
      assert.equal(health.started, 1);
      const live = await send(port, "/health");
      assert.equal(live.status, 200);
      assert.equal(bodyOf(live)["database"], "up");
      assert.equal((await send(port, "/ready")).status, 200);

      health.database = "down";
      assert.equal(
        (await send(port, "/health")).status,
        200,
        "liveness does not follow the database",
      );
      const notReady = await send(port, "/ready");
      assert.equal(notReady.status, 503);
      assert.deepEqual(bodyOf(notReady), { status: "unavailable", reason: "database_down" });

      const post = await send(port, "/ready", { method: "POST" });
      assert.equal(post.status, 405);
      const head = await send(port, "/health", { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.body, "");
      assert.equal(seen.length, 0);
    } finally {
      await server.close(1000);
    }
  });

  it("answers 500 with no detail when the handler throws", async () => {
    const { server, port, log } = await start(() =>
      Promise.reject(new Error("stack-marker at secret/path.ts:1")),
    );
    try {
      const reply = await send(port, "/webhook/github", { method: "POST", body: BODY });
      assert.equal(reply.status, 500);
      assert.deepEqual(bodyOf(reply), { status: "error" });
      assert.ok(!JSON.stringify(log.events).includes("stack-marker"));
    } finally {
      await server.close(1000);
    }
  });

  it("lets a request in flight finish during shutdown, then stops the probe", async () => {
    let release: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const inHandler = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { server, port, health, log } = await start(async () => {
      entered?.();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { status: 202, headers: {}, body: "{}" };
    });
    const pending = send(port, "/webhook/github", { method: "POST", body: BODY });
    await inHandler;
    let closed = false;
    const closing = server.close(5000).then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(closed, false, "close waits for the request in flight");
    await assert.rejects(send(port, "/health"), "new connections are refused while draining");
    release?.();
    const reply = await pending;
    assert.equal(reply.status, 202);
    assert.equal(reply.headers["connection"], "close");
    await closing;
    assert.equal(health.stopped, 1);
    assert.deepEqual(log.names(), ["server.listening", "server.draining", "server.closed"]);
  });

  it("cuts connections that outlive the grace period", async () => {
    // Nothing here waits on wall time: the request is known to be in flight
    // because the handler said so, and the grace period ends when the test
    // moves the clock. A fixed sleep before `close` let a loaded machine close
    // the server before the request arrived, which is a different path (an
    // idle connection is dropped at once, with no drain timeout).
    const clock = new FakeClock();
    let entered: (() => void) | undefined;
    const inHandler = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { server, port, log } = await start(
      () => {
        entered?.();
        return new Promise(() => undefined);
      },
      1024,
      clock,
    );
    const outcome = send(port, "/webhook/github", { method: "POST", body: BODY }).then(
      () => "answered",
      () => "cut",
    );
    await inHandler;
    let closed = false;
    const closing = server.close(50).then(() => {
      closed = true;
    });
    clock.advance(49);
    await flush();
    assert.equal(closed, false, "the request keeps the server open until the grace period ends");
    assert.ok(!log.names().includes("server.drain_timeout"));
    clock.advance(1);
    await closing;
    assert.equal(await outcome, "cut");
    assert.deepEqual(log.names(), [
      "server.listening",
      "server.draining",
      "server.drain_timeout",
      "server.closed",
    ]);
    assert.equal(clock.pendingTimers, 0);
  });

  it("rejects listen when the port is taken", async () => {
    const { handle } = recording();
    const first = await start(handle);
    const second = createWebhookServer({
      handle,
      health: new StubHealth(),
      log: new MemoryLogger(),
      clock: realClock,
      maxBodyBytes: 1024,
    });
    try {
      await assert.rejects(second.listen({ port: first.port, host: HOST }));
    } finally {
      await first.server.close(1000);
    }
  });
});
