import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  parseSecretDeclarations,
  Secret,
  SecretError,
  SecretResolver,
  SecretValueRegistry,
} from "../../src/secrets/index.js";
import type { SecretProvider } from "../../src/secrets/index.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeSecretProvider, inventedValue } from "../fakes/secrets.js";

const first = inventedValue("first");
const second = inventedValue("second");

function setup(
  section: Record<string, unknown>,
  provider: SecretProvider,
  extra: { defaultTtlMs?: number; onResolved?: (value: string) => void } = {},
): { resolver: SecretResolver; clock: FakeClock } {
  const clock = new FakeClock();
  const resolver = new SecretResolver({
    declarations: parseSecretDeclarations(section),
    providers: [provider],
    now: () => clock.now(),
    ...extra,
  });
  return { resolver, clock };
}

async function rejection(promise: Promise<unknown>): Promise<SecretError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SecretError, "expected a SecretError");
    return error;
  }
  return assert.fail("expected a rejection");
}

describe("SecretResolver", () => {
  it("serves a value from memory until its TTL passes, then asks again", async () => {
    const provider = new FakeSecretProvider().set("a", first, second);
    const { resolver, clock } = setup({ a: { source: "fake:a", ttl: "1m" } }, provider);
    assert.equal((await resolver.get("a")).reveal(), first);
    clock.advance(59_999);
    assert.equal((await resolver.get("a")).reveal(), first);
    assert.equal(provider.calls.length, 1);
    clock.advance(1);
    assert.equal((await resolver.get("a")).reveal(), second);
    assert.equal(provider.calls.length, 2);
  });

  it("uses the default TTL and never outlives the provider's own expiry", async () => {
    const provider = new FakeSecretProvider().set("plain", first).set("leased", {
      secret: new Secret(second),
      expiresAt: new Date("2026-01-01T00:00:10.000Z"),
    });
    const { resolver, clock } = setup({ plain: "fake:p", leased: "fake:l" }, provider, {
      defaultTtlMs: 30_000,
    });
    await resolver.get("plain");
    await resolver.get("leased");
    clock.advance(10_000);
    await resolver.get("plain");
    await resolver.get("leased");
    assert.deepEqual(provider.calls, ["plain", "leased", "leased"]);
  });

  it("registers every value with the redactor before a caller sees it", async () => {
    const registry = new SecretValueRegistry();
    const order: string[] = [];
    const provider = new FakeSecretProvider().set("a", first);
    const { resolver } = setup({ a: "fake:a" }, provider, {
      onResolved: (value) => {
        order.push("registered");
        registry.register(value);
      },
    });
    const secret = await resolver.get("a");
    order.push("returned");
    assert.deepEqual(order, ["registered", "returned"]);
    assert.equal(registry.scrub(`sent ${secret.reveal()} to the forge`).includes(first), false);
  });

  it("shares one provider call between concurrent requests", async () => {
    const provider = new FakeSecretProvider().set("a", first);
    let open: () => void = () => undefined;
    provider.gate = new Promise((resolve) => {
      open = resolve;
    });
    const { resolver } = setup({ a: "fake:a" }, provider);
    const both = Promise.all([resolver.get("a"), resolver.get("a"), resolver.refresh("a")]);
    open();
    const [x, y, z] = await both;
    assert.equal(provider.calls.length, 1);
    assert.equal(x, y);
    assert.equal(y, z);
  });

  it("refuses an undeclared name and an unknown scheme without calling a provider", async () => {
    const provider = new FakeSecretProvider();
    const { resolver } = setup({ other: "nowhere:x" }, provider);
    assert.equal((await rejection(resolver.get("missing"))).code, "not-declared");
    assert.equal((await rejection(resolver.get("other"))).code, "unknown-scheme");
    assert.deepEqual(provider.calls, []);
  });

  it("does not cache a failure and does not fall back to an older value", async () => {
    const provider = new FakeSecretProvider().set(
      "a",
      first,
      new SecretError("unavailable", "secret 'a': down", "a"),
      second,
    );
    const { resolver, clock } = setup({ a: { source: "fake:a", ttl: "1s" } }, provider);
    await resolver.get("a");
    clock.advance(1_000);
    const failure = await rejection(resolver.get("a"));
    assert.equal(failure.code, "unavailable");
    assert.equal(failure.retryClass, "transient");
    assert.equal(resolver.status()[0]?.state, "unavailable");
    assert.equal((await resolver.get("a")).reveal(), second);
    assert.equal(resolver.status()[0]?.state, "ok");
  });

  it("replaces a foreign error with one that cannot carry a value", async () => {
    const provider = new FakeSecretProvider().set("a", new Error(`body was ${first}`));
    const { resolver } = setup({ a: "fake:a" }, provider);
    const failure = await rejection(resolver.get("a"));
    assert.equal(failure.code, "unavailable");
    assert.equal(failure.message.includes(first), false);
    assert.equal(JSON.stringify(resolver.status()).includes(first), false);
  });

  it("treats an empty value as not found", async () => {
    const provider = new FakeSecretProvider().set("a", { secret: new Secret("") });
    const { resolver } = setup({ a: "fake:a" }, provider);
    const failure = await rejection(resolver.get("a"));
    assert.equal(failure.code, "not-found");
    assert.equal(failure.retryClass, "fatal");
  });

  it("rejects duplicate schemes", () => {
    assert.throws(
      () =>
        new SecretResolver({
          declarations: [],
          providers: [new FakeSecretProvider("x"), new FakeSecretProvider("x")],
          now: () => new Date(0),
        }),
      SecretError,
    );
  });

  describe("withAuthRetry", () => {
    class Rejected extends Error {}
    const isAuth = (error: unknown): boolean => error instanceof Rejected;

    it("re-resolves once after an auth failure and succeeds with the rotated value", async () => {
      const provider = new FakeSecretProvider().set("a", first, second);
      const { resolver } = setup({ a: "fake:a" }, provider);
      const seen: string[] = [];
      const result = await resolver.withAuthRetry(
        "a",
        (secret) => {
          seen.push(secret.reveal());
          if (secret.reveal() === first) return Promise.reject(new Rejected("401"));
          return Promise.resolve("done");
        },
        isAuth,
      );
      assert.equal(result, "done");
      assert.deepEqual(seen, [first, second]);
      assert.equal((await resolver.get("a")).reveal(), second);
    });

    it("retries at most once", async () => {
      const provider = new FakeSecretProvider().set("a", first, second, inventedValue("third"));
      const { resolver } = setup({ a: "fake:a" }, provider);
      let uses = 0;
      await assert.rejects(
        resolver.withAuthRetry(
          "a",
          () => {
            uses += 1;
            return Promise.reject(new Rejected("401"));
          },
          isAuth,
        ),
        Rejected,
      );
      assert.equal(uses, 2);
      assert.equal(provider.calls.length, 2);
    });

    it("does not repeat a rejected credential when the source still returns the same value", async () => {
      const provider = new FakeSecretProvider().set("a", first);
      const { resolver } = setup({ a: "fake:a" }, provider);
      let uses = 0;
      await assert.rejects(
        resolver.withAuthRetry(
          "a",
          () => {
            uses += 1;
            return Promise.reject(new Rejected("401"));
          },
          isAuth,
        ),
        Rejected,
      );
      assert.equal(uses, 1);
      assert.equal(provider.calls.length, 2);
    });

    it("does not re-resolve for a failure that is not about the credential", async () => {
      const provider = new FakeSecretProvider().set("a", first, second);
      const { resolver } = setup({ a: "fake:a" }, provider);
      await assert.rejects(
        resolver.withAuthRetry("a", () => Promise.reject(new Error("500")), isAuth),
        /500/u,
      );
      assert.equal(provider.calls.length, 1);
    });
  });

  it("reports names, sources and ages but never values", async () => {
    const provider = new FakeSecretProvider()
      .set("good", first)
      .set("gone", new SecretError("not-found", "secret 'gone': no such thing", "gone"));
    const { resolver, clock } = setup(
      { good: "fake:g", gone: "fake:x", odd: "nowhere:y" },
      provider,
    );
    assert.deepEqual(
      resolver.status().map((status) => status.state),
      ["unresolved", "unresolved", "unknown-scheme"],
    );
    const statuses = await resolver.check();
    assert.deepEqual(
      statuses.map((status) => [status.name, status.source, status.state]),
      [
        ["good", "fake:g", "ok"],
        ["gone", "fake:x", "not-found"],
        ["odd", "nowhere:y", "unknown-scheme"],
      ],
    );
    assert.deepEqual(statuses[0]?.resolvedAt, clock.now());
    assert.equal(JSON.stringify(statuses).includes(first), false);
  });
});
