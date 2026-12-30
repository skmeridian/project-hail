import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspect } from "node:util";

import { MemoryEtagCache } from "../../src/forge/etagCache.js";
import { RateBudgetTracker } from "../../src/forge/rateBudget.js";
import { FetchTransport, errorKindForStatus, isOutcomeUnknown } from "../../src/forge/transport.js";
import type { FetchTransportOptions } from "../../src/forge/transport.js";
import { HostError, RateLimited, isHostError } from "../../src/forge/types.js";
import type { AccessToken, TokenProvider } from "../../src/forge/types.js";
import { FakeClock } from "../fakes/clock.js";
import { StubFetch, SteppingClock } from "./stubFetch.js";

/** Hands out `credential-1`, `credential-2`, … so a test can see which one was sent. */
class CountingTokens implements TokenProvider {
  issued = 0;
  invalidated = 0;
  constructor(private readonly shape: Partial<AccessToken> = {}) {}
  token(request: { identity?: string }): Promise<AccessToken> {
    this.issued += 1;
    const who = request.identity === "operator" ? "operator-" : "";
    return Promise.resolve({
      value: `${who}credential-${String(this.issued)}`,
      scheme: "bearer",
      ...this.shape,
    });
  }
  invalidate(): void {
    this.invalidated += 1;
  }
}

function setup(options: Partial<FetchTransportOptions> = {}) {
  const stub = new StubFetch();
  const clock = new SteppingClock();
  const tokens = new CountingTokens();
  const transport = new FetchTransport({
    baseUrl: "https://forge.example/api/v1",
    fetch: stub.fetch,
    tokens,
    clock,
    ...options,
  });
  return { stub, clock, tokens, transport };
}

const repo = { forgeId: "main", slug: "octo-org/widgets" };

describe("FetchTransport requests", () => {
  it("passes an existing response Date header to the optional diagnostic callback", async () => {
    let observed: string | undefined;
    const { stub, transport } = setup({ onDateHeader: (value) => (observed = value) });
    stub.reply({ headers: { Date: "Tue, 29 Dec 2026 18:00:00 GMT" } });
    await transport.request({ method: "GET", path: "user" });
    assert.equal(observed, "Tue, 29 Dec 2026 18:00:00 GMT");
  });

  it("resolves a path against the base and sends default headers and the credential", async () => {
    const { stub, transport } = setup({ defaultHeaders: { Accept: "application/json" } });
    stub.reply({ body: { ok: true }, headers: { "X-Thing": "1" } });
    const response = await transport.request({
      method: "POST",
      path: "/repos/octo-org/widgets/labels",
      headers: { "X-Extra": "yes" },
      body: { name: "bot" },
    });
    assert.deepEqual(response.json, { ok: true });
    assert.equal(response.headers["x-thing"], "1");
    assert.equal(response.notModified, false);
    const [sent] = stub.sent;
    assert.equal(sent?.url, "https://forge.example/api/v1/repos/octo-org/widgets/labels");
    assert.deepEqual(sent?.headers, {
      accept: "application/json",
      "x-extra": "yes",
      authorization: "Bearer credential-1",
      "content-type": "application/json",
    });
    assert.equal(sent?.body, '{"name":"bot"}');
  });

  it("presents each credential scheme as the forge expects", async () => {
    const cases: [Partial<AccessToken>, string][] = [
      [{ scheme: "token" }, "token credential-1"],
      [
        { scheme: "basic", username: "x-token-auth" },
        `Basic ${Buffer.from("x-token-auth:credential-1").toString("base64")}`,
      ],
    ];
    for (const [shape, expected] of cases) {
      const { stub, transport } = setup({ tokens: new CountingTokens(shape) });
      stub.reply({});
      await transport.request({ method: "GET", path: "user" });
      assert.equal(stub.sent[0]?.headers["authorization"], expected);
    }
  });

  it("refuses to send the credential to another origin, without making a request", async () => {
    const { stub, transport } = setup({ extraOrigins: ["https://uploads.forge.example"] });
    await assert.rejects(
      transport.request({ method: "GET", url: "https://evil.example/api/v1/user" }),
      (err) => isHostError(err, "validation"),
    );
    await assert.rejects(
      transport.request({ method: "GET", url: "http://forge.example/api/v1/user" }),
      (err) => isHostError(err, "validation"),
    );
    assert.equal(stub.sent.length, 0);
    stub.reply({});
    await transport.request({ method: "GET", url: "https://uploads.forge.example/file" });
    assert.equal(stub.sent.length, 1);
  });

  it("rejects a request with both or neither of url and path", async () => {
    const { transport } = setup();
    await assert.rejects(transport.request({ method: "GET" }), (err) =>
      isHostError(err, "validation"),
    );
    await assert.rejects(
      transport.request({ method: "GET", path: "a", url: "https://forge.example/a" }),
      (err) => isHostError(err, "validation"),
    );
  });
});

describe("FetchTransport errors", () => {
  it("maps each error status to its kind", () => {
    const expected: [number, string][] = [
      [400, "validation"],
      [401, "forbidden"],
      [403, "forbidden"],
      [404, "not_found"],
      [405, "validation"],
      [409, "conflict"],
      [410, "not_found"],
      [422, "validation"],
      [500, "transient"],
      [502, "transient"],
      [503, "transient"],
    ];
    for (const [status, kind] of expected) assert.equal(errorKindForStatus(status), kind);
  });

  it("throws a HostError with the status and the forge's message", async () => {
    const { stub, transport } = setup();
    stub.reply({ status: 422, body: { message: "Validation   Failed\nfor label" } });
    await assert.rejects(transport.request({ method: "POST", path: "labels", body: {} }), (err) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "validation");
      assert.equal(err.status, 422);
      assert.equal(err.message, "POST /api/v1/labels answered 422: Validation Failed for label");
      return true;
    });
  });

  it("keeps the credential and secret-shaped forge text out of the error", async () => {
    const { stub, transport } = setup();
    const secret = ["gh", "p_"].join("") + "A1b2".repeat(9);
    stub.reply({ status: 403, body: { message: `token ${secret} lacks access` } });
    await assert.rejects(transport.request({ method: "POST", path: "x", body: {} }), (err) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.message.includes(secret), false);
      assert.equal(err.message.includes("credential-1"), false);
      assert.equal(JSON.stringify(err).includes("credential-1"), false);
      return true;
    });
  });

  it("drops a rejected credential and tries once more with a fresh one", async () => {
    const { stub, tokens, transport } = setup();
    stub.reply({ status: 401, body: { message: "Bad credentials" } }, { body: [1] });
    const response = await transport.request({ method: "POST", path: "x", body: {}, repo });
    assert.deepEqual(response.json, [1]);
    assert.equal(tokens.invalidated, 1);
    assert.deepEqual(
      stub.sent.map((sent) => sent.headers["authorization"]),
      ["Bearer credential-1", "Bearer credential-2"],
    );
  });

  it("gives up as forbidden when the fresh credential is rejected too", async () => {
    const { stub, tokens, transport } = setup();
    stub.reply({ status: 401 }, { status: 401 });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) =>
      isHostError(err, "forbidden"),
    );
    assert.equal(stub.sent.length, 2);
    assert.equal(tokens.invalidated, 2);
  });
});

describe("FetchTransport retry", () => {
  it("retries a GET that failed transiently, with growing waits, then succeeds", async () => {
    const { stub, clock, transport } = setup({ retry: { attempts: 4, baseDelayMs: 100 } });
    stub.reply({ status: 503 }, new TypeError("socket closed"), { status: 502 }, { body: "ok" });
    const response = await transport.request({ method: "GET", path: "x" });
    assert.equal(response.text, "ok");
    assert.deepEqual(clock.sleeps, [100, 200, 400]);
  });

  it("stops after the configured number of tries and reports transient", async () => {
    const { stub, transport } = setup({ retry: { attempts: 2 } });
    stub.reply({ status: 500 }, { status: 500 });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) =>
      isHostError(err, "transient"),
    );
    assert.equal(stub.sent.length, 2);
  });

  it("never replays a write, whatever went wrong", async () => {
    for (const failure of [{ status: 503 }, new TypeError("socket closed")]) {
      const { stub, clock, transport } = setup();
      stub.reply(failure);
      await assert.rejects(
        transport.request({ method: "POST", path: "comments", body: { body: "notice" } }),
        (err) => isHostError(err, "transient") && isOutcomeUnknown(err),
      );
      assert.equal(stub.sent.length, 1);
      assert.deepEqual(clock.sleeps, []);
    }
  });

  it("marks a write's outcome unknown only when the request was actually sent", async () => {
    const { stub, transport } = setup({ retry: { attempts: 1 } });
    stub.reply({ status: 201, body: '{"id": 1', headers: { "content-type": "application/json" } });
    await assert.rejects(transport.request({ method: "POST", path: "x", body: {} }), (err) =>
      isOutcomeUnknown(err),
    );
    stub.reply({ status: 422 }, { status: 503 });
    await assert.rejects(transport.request({ method: "POST", path: "x", body: {} }), (err) => {
      return isHostError(err, "validation") && !isOutcomeUnknown(err);
    });
    await assert.rejects(transport.request({ method: "GET", path: "x", etag: "v" }), (err) => {
      return isHostError(err, "transient") && !isOutcomeUnknown(err);
    });
    const unsent = setup({
      tokens: {
        token: () => Promise.reject(new HostError("transient", "token service is down")),
        invalidate: () => undefined,
      },
    });
    await assert.rejects(
      unsent.transport.request({ method: "POST", path: "x", body: {} }),
      (err) => {
        return isHostError(err, "transient") && !isOutcomeUnknown(err);
      },
    );
    assert.equal(unsent.stub.sent.length, 0);
  });

  it("does not retry a final answer", async () => {
    const { stub, transport } = setup();
    stub.reply({ status: 404 });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) =>
      isHostError(err, "not_found"),
    );
    assert.equal(stub.sent.length, 1);
  });

  it("treats a cut-off JSON body as transient, not as an empty answer", async () => {
    const { stub, transport } = setup({ retry: { attempts: 1 } });
    stub.reply({ body: '[{"id": 1}, {"id"', headers: { "content-type": "application/json" } });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) =>
      isHostError(err, "transient"),
    );
  });

  it("keeps the text of a cut-off body out of the error, also out of its cause", async () => {
    const { stub, transport } = setup({ retry: { attempts: 1 } });
    const body = '{"temp_clone_token": invented-clone-value';
    stub.reply({ body, headers: { "content-type": "application/json" } });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.cause, undefined);
      assert.ok(!inspect(err, { depth: null }).includes("invented"));
      return true;
    });
  });

  it("fails a try that exceeds the time limit as transient and aborts the request", async () => {
    const stub = new StubFetch();
    const clock = new FakeClock();
    stub.reply(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(new Error("aborted by signal"));
          });
        }),
    );
    const transport = new FetchTransport({
      baseUrl: "https://forge.example",
      fetch: stub.fetch,
      tokens: new CountingTokens(),
      clock,
      timeoutMs: 5_000,
      retry: { attempts: 1 },
    });
    const pending = transport.request({ method: "GET", path: "slow" });
    await new Promise((resolve) => setImmediate(resolve));
    clock.advance(5_000);
    await assert.rejects(pending, (err) => {
      assert.ok(isHostError(err, "transient"));
      assert.match(err.message, /timed out/u);
      return true;
    });
    assert.equal(clock.pendingTimers, 0);
  });

  it("hands back the caller's own abort reason and does not retry", async () => {
    const { stub, transport } = setup();
    const controller = new AbortController();
    const reason = new Error("shutting down");
    stub.reply(() => {
      controller.abort(reason);
      throw reason;
    });
    await assert.rejects(
      transport.request({ method: "GET", path: "x", signal: controller.signal }),
      (err) => err === reason,
    );
    assert.equal(stub.sent.length, 1);
  });
});

describe("FetchTransport reading the end of a body", () => {
  const streamed = (parts: readonly string[], taken: string[] = []) => ({
    status: 200,
    headers: {
      forEach: (each: (value: string, name: string) => void) => {
        each("application/json", "content-type");
        each('"v1"', "etag");
      },
    },
    text: () => Promise.reject(new Error("the body must not be read whole")),
    body: (async function* () {
      for (const part of parts) {
        await Promise.resolve();
        taken.push(part);
        yield Buffer.from(part, "utf8");
      }
    })(),
  });
  const get = (parts: readonly string[], tailBytes: number) => {
    const { transport } = setup({ fetch: () => Promise.resolve(streamed(parts)) });
    return transport.request({ method: "GET", path: "log", tailBytes });
  };

  it("keeps only the last bytes, says so, and parses nothing", async () => {
    for (const [limit, text, truncated] of [
      [4, "ghij", true],
      [7, "defghij", true],
      [10, "abcdefghij", false],
      [99, "abcdefghij", false],
      [0, "", true],
    ] as const) {
      const answer = await get(["abc", "def", "", "ghij"], limit);
      assert.deepEqual([answer.text, answer.truncated], [text, truncated], String(limit));
      assert.equal(answer.json, undefined);
    }
  });

  it("never puts such a body into the response cache", async () => {
    const cache = new MemoryEtagCache({ maxEntries: 5 });
    let sent: Record<string, string> = {};
    const { transport } = setup({
      etagCache: cache,
      fetch: (_url, init) => {
        sent = init.headers;
        return Promise.resolve(streamed(["{}"]));
      },
    });
    await transport.request({ method: "GET", path: "log", tailBytes: 10 });
    await transport.request({ method: "GET", path: "log", tailBytes: 10 });
    assert.equal(sent["if-none-match"], undefined);
  });
});

describe("FetchTransport aborted writes", () => {
  it("reports a write aborted after it was sent as outcome unknown, keeping the reason", async () => {
    const { stub, transport } = setup();
    const controller = new AbortController();
    const reason = new Error("superseded");
    stub.reply(() => {
      controller.abort(reason);
      throw reason;
    });
    await assert.rejects(
      transport.request({ method: "POST", path: "merge", body: {}, signal: controller.signal }),
      (err) => {
        assert.ok(isOutcomeUnknown(err), "the forge may have applied it");
        assert.equal(err.cause, reason);
        return true;
      },
    );
    assert.equal(stub.sent.length, 1);
  });

  it("hands back the caller's reason when a write was aborted before anything was sent", async () => {
    const { stub, transport } = setup();
    const reason = new Error("shutting down");
    await assert.rejects(
      transport.request({
        method: "POST",
        path: "merge",
        body: {},
        signal: AbortSignal.abort(reason),
      }),
      (err) => err === reason,
    );
    assert.equal(stub.sent.length, 0);
  });
});

describe("FetchTransport rate limits", () => {
  const reset = Math.floor(Date.parse("2026-01-01T00:30:00Z") / 1000);

  it("reports an exhausted primary limit with the forge's reset time, without retrying", async () => {
    const { stub, transport } = setup();
    stub.reply({
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      body: { message: "API rate limit exceeded" },
    });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) => {
      assert.ok(err instanceof RateLimited);
      assert.equal(err.scope, "primary");
      assert.equal(err.resetAt.toISOString(), "2026-01-01T00:30:00.000Z");
      return true;
    });
    assert.equal(stub.sent.length, 1);
  });

  it("reports a secondary limit from the wait header, or a minute when no time is stated", async () => {
    const { stub, transport } = setup();
    stub.reply(
      { status: 429, headers: { "retry-after": "30" } },
      { status: 403, body: { message: "You have exceeded a secondary rate limit." } },
    );
    const waits: [string, string][] = [];
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(transport.request({ method: "POST", path: "x", body: {} }), (err) => {
        assert.ok(err instanceof RateLimited);
        waits.push([err.scope, err.resetAt.toISOString()]);
        return true;
      });
    }
    assert.deepEqual(waits, [
      ["secondary", "2026-01-01T00:00:30.000Z"],
      ["secondary", "2026-01-01T00:01:00.000Z"],
    ]);
  });

  it("keeps a plain permission error apart from a rate limit", async () => {
    const { stub, transport } = setup();
    stub.reply({
      status: 403,
      headers: { "x-ratelimit-remaining": "4990", "x-ratelimit-reset": String(reset) },
      body: { message: "Resource not accessible by integration" },
    });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) => {
      assert.equal(err instanceof RateLimited, false);
      return isHostError(err, "forbidden");
    });
  });

  it("stops sending once the budget is spent, until the reset", async () => {
    const budget = new RateBudgetTracker();
    const { stub, clock, transport } = setup({ budgetFor: () => budget });
    const headers = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(reset),
    };
    stub.reply({ body: [], headers }, { body: [] });
    await transport.request({ method: "GET", path: "x" });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), (err) => {
      assert.ok(err instanceof RateLimited);
      assert.equal(err.resetAt.toISOString(), "2026-01-01T00:30:00.000Z");
      return true;
    });
    assert.equal(stub.sent.length, 1, "the refused request never left the host");
    assert.equal(budget.snapshot(clock.now())[0]?.remaining, 0);
    clock.advance(31 * 60_000);
    await transport.request({ method: "GET", path: "x" });
    assert.equal(stub.sent.length, 2);
  });

  it("holds every request back while a secondary limit is in force", async () => {
    const budget = new RateBudgetTracker();
    const { stub, transport } = setup({ budgetFor: () => budget });
    stub.reply({ status: 429, headers: { "retry-after": "120" } });
    await assert.rejects(transport.request({ method: "GET", path: "x" }), RateLimited);
    await assert.rejects(transport.request({ method: "GET", path: "y" }), RateLimited);
    await assert.rejects(transport.request({ method: "POST", path: "y", body: {} }), RateLimited);
    assert.equal(stub.sent.length, 1);
  });

  it("still reads after a write was refused for its pace, but writes nothing", async () => {
    const budget = new RateBudgetTracker();
    const { stub, transport } = setup({ budgetFor: () => budget });
    stub.reply({ status: 429, headers: { "retry-after": "120" } }, { body: [] });
    const write = { method: "POST", path: "x", body: {} } as const;
    await assert.rejects(transport.request(write), RateLimited);
    await transport.request({ method: "GET", path: "x" });
    await assert.rejects(transport.request(write), RateLimited);
    assert.equal(stub.sent.length, 2);
  });

  describe("a write that must not wait for a pause of writes", () => {
    const write = { method: "POST", path: "x", body: {} } as const;
    const urgent = { ...write, pastWritePause: true } as const;
    const read = { method: "GET", path: "x" } as const;
    const paced = { status: 429, headers: { "retry-after": "120" } };

    it("goes out during one, and other writes still wait", async () => {
      const budget = new RateBudgetTracker();
      const { stub, transport } = setup({ budgetFor: () => budget });
      stub.reply(paced, { body: {} });
      await assert.rejects(transport.request(write), RateLimited);
      await transport.request(urgent);
      await assert.rejects(transport.request(write), RateLimited);
      assert.equal(stub.sent.length, 2);
    });

    it("waits during a pause of everything", async () => {
      const budget = new RateBudgetTracker();
      const { stub, transport } = setup({ budgetFor: () => budget });
      stub.reply(paced);
      await assert.rejects(transport.request(read), RateLimited);
      await assert.rejects(transport.request(urgent), RateLimited);
      assert.equal(stub.sent.length, 1);
    });

    it("waits while the hourly limit is spent, also when writes are paused as well", async () => {
      for (const first of [[], [paced]]) {
        const budget = new RateBudgetTracker();
        const { stub, transport } = setup({ budgetFor: () => budget });
        const reset = String(Date.parse("2026-01-01T00:30:00Z") / 1000);
        const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset };
        stub.reply(...first, { status: 403, headers: spent });
        if (first.length > 0) await assert.rejects(transport.request(write), RateLimited);
        await assert.rejects(transport.request(read), RateLimited);
        await assert.rejects(
          transport.request(urgent),
          (error) => error instanceof RateLimited && error.scope === "primary",
        );
        assert.equal(stub.sent.length, first.length + 1);
      }
    });

    it("stops everything when it is refused during the pause, for the time stated", async () => {
      const budget = new RateBudgetTracker();
      const { stub, transport } = setup({ budgetFor: () => budget });
      stub.reply(paced, paced);
      await assert.rejects(transport.request(write), RateLimited);
      await assert.rejects(transport.request(urgent), RateLimited);
      await assert.rejects(transport.request(urgent), RateLimited);
      await assert.rejects(transport.request(read), RateLimited);
      assert.equal(stub.sent.length, 2);
    });

    it("leaves reads free when it is the first to be refused, like any write", async () => {
      const budget = new RateBudgetTracker();
      const { stub, transport } = setup({ budgetFor: () => budget });
      stub.reply(paced, { body: [] });
      await assert.rejects(transport.request(urgent), RateLimited);
      await transport.request(read);
      assert.equal(stub.sent.length, 2);
    });
  });
});

describe("FetchTransport conditional requests", () => {
  it("sends the caller's validator and reports 304 as notModified", async () => {
    const { stub, transport } = setup();
    stub.reply({ status: 304, headers: { etag: '"v1"' } });
    const response = await transport.request({ method: "GET", path: "x", etag: '"v1"' });
    assert.equal(stub.sent[0]?.headers["if-none-match"], '"v1"');
    assert.equal(response.notModified, true);
    assert.equal(response.status, 304);
    assert.equal(response.json, undefined);
  });

  it("revalidates transparently and serves the stored body on 304", async () => {
    const { stub, transport } = setup({ etagCache: new MemoryEtagCache() });
    stub.reply(
      { body: { title: "Add a widget" }, headers: { etag: 'W/"v1"' } },
      { status: 304, headers: { "x-ratelimit-remaining": "4999" } },
      { body: { title: "Renamed" }, headers: { etag: 'W/"v2"' } },
      { status: 304 },
    );
    const first = await transport.request({ method: "GET", path: "pulls/7", repo });
    const second = await transport.request({ method: "GET", path: "pulls/7", repo });
    assert.equal(stub.sent[0]?.headers["if-none-match"], undefined);
    assert.equal(stub.sent[1]?.headers["if-none-match"], 'W/"v1"');
    assert.deepEqual(second.json, first.json);
    assert.equal(second.status, 200);
    assert.equal(second.notModified, false);
    assert.equal(second.headers["x-ratelimit-remaining"], "4999");
    const third = await transport.request({ method: "GET", path: "pulls/7", repo });
    assert.deepEqual(third.json, { title: "Renamed" });
    const fourth = await transport.request({ method: "GET", path: "pulls/7", repo });
    assert.equal(stub.sent[3]?.headers["if-none-match"], 'W/"v2"');
    assert.deepEqual(fourth.json, { title: "Renamed" });
  });

  it("never shares a stored body between identities or media types", async () => {
    const { stub, transport } = setup({ etagCache: new MemoryEtagCache() });
    stub.reply({ body: { a: 1 }, headers: { etag: '"v1"' } }, { body: { a: 1 } }, { body: "diff" });
    await transport.request({ method: "GET", path: "pulls/7", repo });
    await transport.request({ method: "GET", path: "pulls/7", repo, identity: "operator" });
    await transport.request({
      method: "GET",
      path: "pulls/7",
      repo,
      headers: { accept: "text/x-diff" },
    });
    assert.equal(stub.sent[1]?.headers["if-none-match"], undefined);
    assert.equal(stub.sent[2]?.headers["if-none-match"], undefined);
  });
});
