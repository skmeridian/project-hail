import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi } from "../../../src/forge/github/api.js";
import { createGhCliTokenSource, withGhCliOperator } from "../../../src/forge/github/ghCli.js";
import type { CommandRunner } from "../../../src/forge/github/ghCli.js";
import { createWritePacer } from "../../../src/forge/github/pacing.js";
import { RateLimited, isHostError } from "../../../src/forge/types.js";
import type { TokenProvider } from "../../../src/forge/types.js";
import { API, StubTransport, data } from "./stubTransport.js";

/** A clock whose `sleep` moves time forward at once and records the wait. */
function instantClock(): {
  now(): Date;
  sleep(ms: number): Promise<void>;
  slept: number[];
  advance(ms: number): void;
} {
  let ms = Date.parse("2026-01-01T00:00:00Z");
  const slept: number[] = [];
  return {
    now: () => new Date(ms),
    sleep: (wait) => {
      slept.push(wait);
      ms += wait;
      return Promise.resolve();
    },
    slept,
    advance: (wait) => {
      ms += wait;
    },
  };
}

describe("write pacer", () => {
  it("runs writes one at a time, at least a second apart", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock });
    const order: string[] = [];
    let running = 0;
    const write = (name: string) => async (): Promise<string> => {
      running += 1;
      assert.equal(running, 1, "writes never overlap");
      await Promise.resolve();
      order.push(name);
      running -= 1;
      return name;
    };
    const results = await Promise.all([
      pacer.run("bot", write("a")),
      pacer.run("bot", write("b")),
      pacer.run(undefined, write("c")),
    ]);
    assert.deepEqual(results, ["a", "b", "c"]);
    assert.deepEqual(order, ["a", "b", "c"]);
    assert.deepEqual(clock.slept, [1000, 1000]);
  });

  it("does not wait when the last write is old enough, and paces identities separately", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock });
    await pacer.run("bot", () => Promise.resolve());
    await pacer.run("operator", () => Promise.resolve());
    clock.advance(5000);
    await pacer.run("bot", () => Promise.resolve());
    assert.deepEqual(clock.slept, []);
  });

  it("backs off after a secondary rate limit without holding the worker", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock });
    const soon = new Date(clock.now().getTime() + 5_000);
    await assert.rejects(
      pacer.run("bot", () => Promise.reject(new RateLimited("slow down", "secondary", soon))),
      RateLimited,
    );
    let ran = false;
    await assert.rejects(
      pacer.run("bot", () => {
        ran = true;
        return Promise.resolve();
      }),
      (err) => {
        assert.ok(err instanceof RateLimited);
        // The stated reset was five seconds; the floor is three minutes.
        assert.equal(err.resetAt.getTime(), Date.parse("2026-01-01T00:03:00Z"));
        return true;
      },
    );
    assert.equal(ran, false);
    assert.deepEqual(clock.slept, []);
    // Another identity is unaffected, and the first recovers after the back-off.
    await pacer.run("operator", () => Promise.resolve());
    clock.advance(181_000);
    await pacer.run("bot", () => Promise.resolve());
  });

  it("lets a write past the back-off that must not wait, until that one is refused", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock });
    const past = { pastWritePause: true } as const;
    const refuse = (ms: number) => () =>
      Promise.reject(
        new RateLimited("slow down", "secondary", new Date(clock.now().getTime() + ms)),
      );
    const done = () => Promise.resolve("sent");
    await assert.rejects(pacer.run("bot", refuse(5_000)), RateLimited);
    assert.equal(await pacer.run("bot", done, past), "sent");
    await assert.rejects(pacer.run("bot", done), RateLimited, "any other write waits");
    await assert.rejects(pacer.run("bot", refuse(60_000), past), RateLimited);
    await assert.rejects(pacer.run("bot", done, past), RateLimited);
    clock.advance(60_000);
    assert.equal(await pacer.run("bot", done, past), "sent", "the stated time, not three minutes");
  });

  it("keeps twice the gap for ten minutes after the back-off", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock, minIntervalMs: 1500 });
    const write = () => pacer.run("bot", () => Promise.resolve());
    const refused = new RateLimited("slow down", "secondary", clock.now());
    await assert.rejects(pacer.run("bot", () => Promise.reject(refused)));
    clock.advance(180_000);
    await write();
    await write();
    assert.deepEqual(clock.slept, [3000]);
    clock.advance(600_000);
    await write();
    await write();
    assert.deepEqual(clock.slept, [3000, 1500]);
  });

  it("tells the gap in force, which is wider for a while after a pause", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock, minIntervalMs: 15_000 });
    assert.equal(pacer.spacing(undefined), 15_000);
    const refused = new RateLimited("slow down", "secondary", clock.now());
    await assert.rejects(pacer.run(undefined, () => Promise.reject(refused)));
    assert.equal(pacer.spacing(undefined), 30_000);
    clock.advance(13 * 60_000);
    assert.equal(pacer.spacing(undefined), 15_000);
  });

  it("keeps going after a failed write and does not back off for other errors", async () => {
    const clock = instantClock();
    const pacer = createWritePacer({ clock });
    await assert.rejects(
      pacer.run("bot", () => Promise.reject(new Error("boom"))),
      /boom/u,
    );
    const primary = new RateLimited("quota", "primary", new Date(clock.now().getTime() + 9e6));
    await assert.rejects(
      pacer.run("bot", () => Promise.reject(primary)),
      RateLimited,
    );
    assert.equal(await pacer.run("bot", () => Promise.resolve("ok")), "ok");
  });
});

describe("gh command-line credential source", () => {
  const SECRET = "invented-operator-token";

  function runner(reply: { exitCode: number | null; stdout: string } | Error): CommandRunner & {
    calls: { file: string; args: readonly string[] }[];
  } {
    const calls: { file: string; args: readonly string[] }[] = [];
    return {
      calls,
      run: (file, args) => {
        calls.push({ file, args });
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      },
    };
  }

  it("asks the client for its token with an argument array", async () => {
    const gh = runner({ exitCode: 0, stdout: `${SECRET}\r\n` });
    const source = createGhCliTokenSource({ runner: gh, hostname: "forge.example", user: "alice" });
    assert.deepEqual(await source(), { value: SECRET, scheme: "bearer" });
    assert.deepEqual(gh.calls, [
      { file: "gh", args: ["auth", "token", "--hostname", "forge.example", "--user", "alice"] },
    ]);
  });

  it("reuses the token for a while, then asks again", async () => {
    let now = 0;
    const gh = runner({ exitCode: 0, stdout: SECRET });
    const source = createGhCliTokenSource({ runner: gh, now: () => new Date(now), ttlMs: 1000 });
    await source();
    await source();
    assert.equal(gh.calls.length, 1);
    assert.deepEqual(gh.calls[0]?.args, ["auth", "token"]);
    now = 1001;
    await source();
    assert.equal(gh.calls.length, 2);
  });

  it("fails closed without leaking what the client printed", async () => {
    const replies = [
      { exitCode: 1, stdout: SECRET },
      { exitCode: 0, stdout: "" },
      { exitCode: 0, stdout: `${SECRET} trailing words` },
      { exitCode: null, stdout: SECRET },
      new Error(`spawn failed near ${SECRET}`),
    ];
    for (const reply of replies) {
      await assert.rejects(createGhCliTokenSource({ runner: runner(reply) })(), (err) => {
        assert.ok(isHostError(err, "forbidden"));
        assert.equal(err.message.includes(SECRET), false);
        return true;
      });
    }
  });

  it("serves only the operator identity", async () => {
    const invalidated: unknown[] = [];
    const base: TokenProvider = {
      token: () => Promise.resolve({ value: "invented-bot-token", scheme: "bearer" }),
      invalidate: (request) => {
        invalidated.push(request);
      },
    };
    const provider = withGhCliOperator(base, () =>
      Promise.resolve({ value: SECRET, scheme: "bearer" }),
    );
    assert.equal((await provider.token({ identity: "operator" })).value, SECRET);
    assert.equal((await provider.token({ identity: "bot" })).value, "invented-bot-token");
    assert.equal((await provider.token({})).value, "invented-bot-token");
    provider.invalidate({ identity: "operator" });
    provider.invalidate({ identity: "bot" });
    assert.deepEqual(invalidated, [{ identity: "bot" }]);
  });
});

describe("read-scoped credentials", () => {
  it("sends every read through the read transport and every write through the other", async () => {
    const reads = new StubTransport();
    const writes = new StubTransport();
    reads
      .on("GET", "/repos/octo-org/widgets", { json: { default_branch: "main" } })
      .onGraphql("viewer", () => data({ viewer: { __typename: "Bot", login: "hail-bot" } }));
    writes
      .on("POST", "/repos/octo-org/widgets/issues/7/labels", { json: [] })
      .onGraphql("resolveReviewThread", () =>
        data({ resolveReviewThread: { thread: { isResolved: true } } }),
      );
    const api = new GitHubApi({ transport: writes, readTransport: reads, apiUrl: API });
    const repo = { forgeId: "github", slug: "octo-org/widgets" };

    await api.json({ method: "GET", path: "/repos/octo-org/widgets", repo });
    await api.graphql("query { viewer { __typename login } }", {});
    assert.equal(reads.requests.length, 2);
    assert.equal(writes.requests.length, 0);

    await api.rest({ method: "POST", path: "/repos/octo-org/widgets/issues/7/labels", body: {} });
    await api.graphql(
      "mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { isResolved } } }",
      { id: "T1" },
    );
    assert.equal(reads.requests.length, 2);
    assert.equal(writes.requests.length, 2);
  });
});
