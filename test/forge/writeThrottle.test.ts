import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError } from "../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../src/forge/types.js";
import { withWriteThrottle } from "../../src/forge/writeThrottle.js";
import { FakeClock } from "../fakes/clock.js";

const ok: HttpResponse = {
  status: 200,
  headers: {},
  json: undefined,
  text: "",
  notModified: false,
};
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Records when each request started and lets the test finish requests by hand. */
function recorder(clock: FakeClock) {
  const started: { path: string; at: number }[] = [];
  const finishers: ((error?: Error) => void)[] = [];
  let active = 0;
  let maxActive = 0;
  const inner: HttpTransport = {
    request(request) {
      started.push({ path: request.path ?? "", at: clock.now().getTime() });
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve, reject) => {
        finishers.push((error) => {
          active -= 1;
          if (error === undefined) resolve(ok);
          else reject(error);
        });
      });
    },
  };
  return {
    inner,
    started,
    finish: (error?: Error) => finishers.shift()?.(error),
    peak: () => maxActive,
  };
}

const post = (path: string, extra: Partial<HttpRequest> = {}): HttpRequest => ({
  method: "POST",
  path,
  body: {},
  ...extra,
});

describe("withWriteThrottle", () => {
  it("sends writes one at a time, in order, with the minimum pause between them", async () => {
    const clock = new FakeClock();
    const { inner, started, finish, peak } = recorder(clock);
    const start = clock.now().getTime();
    const throttled = withWriteThrottle(inner, { clock, minSpacingMs: 1_000 });
    const all = Promise.all([post("a"), post("b"), post("c")].map((r) => throttled.request(r)));
    await settle();
    assert.deepEqual(
      started.map((entry) => entry.path),
      ["a"],
    );
    clock.advance(250);
    finish();
    await settle();
    assert.equal(started.length, 1, "b waits for the pause after a finished");
    clock.advance(999);
    await settle();
    assert.equal(started.length, 1);
    clock.advance(1);
    await settle();
    assert.deepEqual(
      started.map((entry) => entry.at - start),
      [0, 1_250],
    );
    finish();
    await settle();
    clock.advance(1_000);
    await settle();
    finish();
    await all;
    assert.deepEqual(
      started.map((entry) => entry.path),
      ["a", "b", "c"],
    );
    assert.equal(peak(), 1);
  });

  it("lets reads through without waiting", async () => {
    const clock = new FakeClock();
    const { inner, started, finish } = recorder(clock);
    const throttled = withWriteThrottle(inner, { clock, minSpacingMs: 1_000 });
    const write = throttled.request(post("write"));
    const read = throttled.request({ method: "GET", path: "read" });
    await settle();
    assert.deepEqual(started.map((entry) => entry.path).sort(), ["read", "write"]);
    finish();
    finish();
    await Promise.all([write, read]);
  });

  it("keeps going after a failed write", async () => {
    const clock = new FakeClock();
    const { inner, started, finish } = recorder(clock);
    const throttled = withWriteThrottle(inner, { clock, minSpacingMs: 0 });
    const first = throttled.request(post("a"));
    const second = throttled.request(post("b"));
    await settle();
    finish(new HostError("validation", "refused"));
    await assert.rejects(first, HostError);
    await settle();
    assert.deepEqual(
      started.map((entry) => entry.path),
      ["a", "b"],
    );
    finish();
    await second;
  });

  it("does not send a write that was aborted while it waited", async () => {
    const clock = new FakeClock();
    const { inner, started, finish } = recorder(clock);
    const throttled = withWriteThrottle(inner, { clock, minSpacingMs: 1_000 });
    const controller = new AbortController();
    const first = throttled.request(post("a"));
    const second = throttled.request(post("b", { signal: controller.signal }));
    const third = throttled.request(post("c"));
    await settle();
    finish();
    await first;
    await settle();
    controller.abort(new Error("superseded"));
    await assert.rejects(second, /superseded/u);
    clock.advance(1_000);
    await settle();
    assert.deepEqual(
      started.map((entry) => entry.path),
      ["a", "c"],
    );
    finish();
    await third;
  });

  it("paces each identity separately and honours a custom write test", async () => {
    const clock = new FakeClock();
    const { inner, started, finish } = recorder(clock);
    const throttled = withWriteThrottle(inner, {
      clock,
      minSpacingMs: 1_000,
      isWrite: (request) => request.method !== "GET" && request.path !== "graphql-query",
    });
    const pending = [
      throttled.request(post("bot-1")),
      throttled.request(post("bot-2")),
      throttled.request(post("operator-1", { identity: "operator" })),
      throttled.request(post("graphql-query")),
    ];
    await settle();
    assert.deepEqual(started.map((entry) => entry.path).sort(), [
      "bot-1",
      "graphql-query",
      "operator-1",
    ]);
    finish();
    finish();
    finish();
    await settle();
    clock.advance(1_000);
    await settle();
    finish();
    await Promise.all(pending);
  });
});
