// Behaviour every breaker store must have. Run against the in-memory fake
// (unit test) and against Postgres (integration test).
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { ProbingBreakerStore } from "../../src/core/breakers.js";
import { probeAttempts } from "../../src/core/breakers.js";
import type { BreakerRecord, NewBreaker } from "../../src/core/types.js";

const at = (iso: string): Date => new Date(iso);
/** The instant the store under test must use as "now" for `open` and `close`. */
export const CONTRACT_NOW = at("2026-03-01T12:00:00Z");
const LATER = at("2026-03-01T13:00:00Z");

type Open = NewBreaker & { readonly scope: "runner" | "global" };
const breaker = (over: Partial<Open> = {}): Open => ({
  scope: "runner",
  scopeId: "hosted",
  reason: "usage-exhausted",
  until: null,
  nextProbeAt: null,
  detail: { code: "provider-usage-exhausted" },
  ...over,
});

/** The store under test must know this pull request. */
export const CONTRACT_THREAD = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets", pr: 7 };
/** A pause of the repository of {@link CONTRACT_THREAD}. */
const repoPause: NewBreaker = {
  ...{ scope: "repo", threadKey: CONTRACT_THREAD.threadKey, scopeId: "", reason: "budget" },
  ...{ until: null, nextProbeAt: null, detail: {} },
};

/** Registers the shared breaker tests. `make` returns an empty store whose clock reads `CONTRACT_NOW`. */
export function breakerStoreContract(name: string, make: () => Promise<ProbingBreakerStore>): void {
  describe(`breaker store contract: ${name}`, () => {
    let store: ProbingBreakerStore;
    beforeEach(async () => {
      store = await make();
    });

    it("starts empty", async () => {
      assert.deepEqual(await store.listOpen(CONTRACT_NOW), []);
      assert.equal(await store.get("global", ""), null);
      assert.equal(await store.close("global", "", "alice"), false);
    });

    it("opens, reads back and closes a breaker", async () => {
      await store.open(breaker({ until: LATER }));
      const expected: BreakerRecord = { ...breaker({ until: LATER }), openedAt: CONTRACT_NOW };
      assert.deepEqual(await store.get("runner", "hosted"), expected);
      assert.deepEqual(await store.listOpen(CONTRACT_NOW), [expected]);
      assert.equal(await store.close("runner", "hosted", "alice"), true);
      assert.equal(await store.close("runner", "hosted", "alice"), false);
      assert.deepEqual(await store.listOpen(CONTRACT_NOW), []);
    });

    it("keeps scopes apart, including the global scope", async () => {
      await store.open(breaker());
      await store.open(breaker({ scope: "global", scopeId: "", reason: "budget" }));
      await store.open(repoPause);
      assert.equal((await store.listOpen(CONTRACT_NOW)).length, 3);
      assert.equal((await store.get("global", ""))?.reason, "budget");
      assert.equal((await store.get("runner", "hosted"))?.reason, "usage-exhausted");
      assert.equal(await store.get("runner", "other"), null);
    });

    it("lists the pause of a repository under the repository of the thread it names", async () => {
      assert.equal(await store.openIfAbsent(repoPause, CONTRACT_NOW), true);
      assert.equal(await store.openIfAbsent(repoPause, CONTRACT_NOW), false);
      await store.open({ ...repoPause, reason: "manual" });
      assert.equal((await store.get("repo", CONTRACT_THREAD.repo))?.reason, "manual");
      assert.equal((await store.listOpen(CONTRACT_NOW)).length, 1);
    });

    it("does not list a timed breaker once its time has passed", async () => {
      await store.open(breaker({ until: LATER }));
      await store.open(breaker({ scope: "global", scopeId: "" }));
      const before = await store.listOpen(at("2026-03-01T12:59:59Z"));
      assert.equal(before.length, 2);
      const after = await store.listOpen(LATER);
      assert.deepEqual(
        after.map((b) => b.scope),
        ["global"],
      );
    });

    it("open replaces; openIfAbsent never replaces an unexpired breaker", async () => {
      await store.open(breaker({ reason: "auth" }));
      await store.open(breaker({ reason: "outdated" }));
      assert.equal((await store.get("runner", "hosted"))?.reason, "outdated");
      assert.equal(await store.openIfAbsent(breaker({ reason: "budget" }), CONTRACT_NOW), false);
      assert.equal((await store.get("runner", "hosted"))?.reason, "outdated");
      const other = breaker({ scopeId: "local" });
      assert.equal(await store.openIfAbsent(other, LATER), true);
      assert.equal((await store.get("runner", "local"))?.openedAt.getTime(), LATER.getTime());
    });

    it("openIfAbsent re-opens over a breaker whose time has passed", async () => {
      await store.open(breaker({ until: LATER }));
      const next = breaker({ reason: "budget", until: at("2026-03-02T00:00:00Z") });
      assert.equal(await store.openIfAbsent(next, at("2026-03-01T12:30:00Z")), false);
      assert.equal(await store.openIfAbsent(next, LATER), true);
      assert.equal((await store.get("runner", "hosted"))?.reason, "budget");
    });

    it("lets exactly one of many concurrent callers open a breaker", async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => store.openIfAbsent(breaker(), CONTRACT_NOW)),
      );
      assert.equal(results.filter(Boolean).length, 1);
    });

    it("hands a due probe to exactly one of many concurrent claimers", async () => {
      await store.open(breaker({ nextProbeAt: CONTRACT_NOW }));
      const early = await store.claimProbe("runner", "hosted", at("2026-03-01T11:59:59Z"), LATER);
      assert.equal(early, null);
      const claims = await Promise.all(
        Array.from({ length: 8 }, () => store.claimProbe("runner", "hosted", CONTRACT_NOW, LATER)),
      );
      const won = claims.filter((claim) => claim !== null);
      assert.equal(won.length, 1);
      assert.equal(won[0]?.nextProbeAt?.getTime(), LATER.getTime());
      // The lease has passed: the probe can be claimed again.
      assert.notEqual(await store.claimProbe("runner", "hosted", LATER, LATER), null);
    });

    it("does not offer a probe for a manual or timed breaker, or a missing one", async () => {
      await store.open(breaker());
      await store.open(breaker({ scopeId: "timed", until: LATER, nextProbeAt: CONTRACT_NOW }));
      assert.equal(await store.claimProbe("runner", "hosted", LATER, LATER), null);
      assert.equal(await store.claimProbe("runner", "timed", CONTRACT_NOW, LATER), null);
      assert.equal(await store.claimProbe("runner", "missing", LATER, LATER), null);
    });

    it("counts failed probes and schedules the next one", async () => {
      await store.open(breaker({ nextProbeAt: CONTRACT_NOW }));
      await store.probeFailed("runner", "hosted", LATER);
      await store.probeFailed("runner", "hosted", at("2026-03-01T15:00:00Z"));
      const row = await store.get("runner", "hosted");
      assert.ok(row);
      assert.equal(probeAttempts(row), 2);
      assert.equal(row.detail["code"], "provider-usage-exhausted");
      assert.equal(row.nextProbeAt?.toISOString(), "2026-03-01T15:00:00.000Z");
      await store.probeFailed("runner", "missing", LATER); // harmless
    });
  });
}
