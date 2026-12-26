// The behavioural contract of the resource ledger, written once and run
// against both the in-memory fake and the Postgres store.
import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { NewResource, OwnerRef, ResourceStore } from "../../src/core/resources.js";
import {
  DEFAULT_TTL_MS,
  ResourceConflictError,
  ResourceUnavailableError,
} from "../../src/core/resources.js";

/** A clock the test moves by hand. */
export class ManualClock {
  private ms = Date.parse("2031-03-04T12:00:00Z");
  readonly now = (): Date => new Date(this.ms);
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** Builds an empty store bound to `clock`, and a way to dispose of it. */
export type StoreFactory = (
  clock: ManualClock,
) => Promise<{ store: ResourceStore; dispose: () => Promise<void> }>;

const HOST = "worker-a";
const JOB: OwnerRef = { kind: "job", id: "41", lease: "1" };
const WORK = path.resolve("/srv/hail/work");
const MINUTE = 60_000;

let counter = 0;
function workspace(overrides: Partial<NewResource> = {}): NewResource {
  counter += 1;
  return {
    kind: "workspace",
    locator: path.join(WORK, `ws-${String(counter)}`),
    host: HOST,
    owner: JOB,
    ...overrides,
  };
}

export function resourceStoreSuite(name: string, factory: StoreFactory): void {
  describe(`ResourceStore contract: ${name}`, () => {
    let clock: ManualClock;
    let store: ResourceStore;
    let dispose: () => Promise<void>;

    beforeEach(async () => {
      clock = new ManualClock();
      ({ store, dispose } = await factory(clock));
    });
    afterEach(async () => {
      await dispose();
    });

    it("registers an active row with an owner, an expiry and no holder", async () => {
      const expiresAt = new Date(clock.now().getTime() + 5 * MINUTE);
      const row = await store.register(workspace({ expiresAt, meta: { purpose: "review" } }));
      assert.equal(row.state, "active");
      assert.equal(row.version, 1);
      assert.deepEqual(row.owner, JOB);
      assert.equal(row.holder, null);
      assert.equal(row.dependsOn, null);
      assert.equal(row.attempts, 0);
      assert.equal(row.releasedAt, null);
      assert.deepEqual(row.meta, { purpose: "review" });
      assert.equal(row.expiresAt.getTime(), expiresAt.getTime());
      assert.equal(row.createdAt.getTime(), clock.now().getTime());
      assert.deepEqual(await store.get(row.id), row);
    });

    it("gives every row an expiry even when the creator names none", async () => {
      const row = await store.register(workspace());
      assert.equal(row.expiresAt.getTime(), clock.now().getTime() + DEFAULT_TTL_MS.workspace);
    });

    it("rejects a path resource whose locator is not absolute, and empty fields", async () => {
      await assert.rejects(store.register(workspace({ locator: "relative/ws" })), TypeError);
      await assert.rejects(store.register(workspace({ locator: " " })), TypeError);
      await assert.rejects(store.register(workspace({ host: "" })), TypeError);
      await assert.rejects(
        store.register(workspace({ owner: { kind: "job", id: "" } })),
        TypeError,
      );
      assert.deepEqual(await store.list(), []);
    });

    it("accepts a non-path locator for a process", async () => {
      const row = await store.register(workspace({ kind: "process", locator: "pending" }));
      assert.equal(await store.setLocator(row.id, "4242"), true);
      assert.equal((await store.get(row.id))?.locator, "4242");
    });

    it("never lets two live resources share a locator", async () => {
      const first = await store.register(workspace());
      const same = { ...workspace(), locator: first.locator };
      await assert.rejects(store.register(same), ResourceConflictError);

      await store.register({ ...same, host: "worker-b" }); // another machine's path
      await store.register({ ...same, kind: "tempdir" }); // another kind

      await store.release(first.id);
      const reused = await store.register(same);
      assert.notEqual(reused.id, first.id);
    });

    it("refuses to move a locator onto a live one", async () => {
      const a = await store.register(workspace({ kind: "process", locator: "100" }));
      const b = await store.register(workspace({ kind: "process", locator: "pending-b" }));
      await assert.rejects(store.setLocator(b.id, a.locator), ResourceConflictError);
      await assert.rejects(store.setLocator(b.id, ""), TypeError);
    });

    it("only changes the locator of an active row", async () => {
      const row = await store.register(workspace({ kind: "process", locator: "pending" }));
      await store.release(row.id);
      assert.equal(await store.setLocator(row.id, "77"), false);
      assert.equal(await store.setLocator("999999", "77"), false);
    });

    it("release is idempotent and ignores unknown ids", async () => {
      const row = await store.register(workspace());
      clock.advance(1000);
      await store.release(row.id);
      const released = await store.get(row.id);
      assert.equal(released?.state, "released");
      assert.equal(released?.releasedAt?.getTime(), clock.now().getTime());
      clock.advance(1000);
      await store.release(row.id);
      assert.equal(
        (await store.get(row.id))?.releasedAt?.getTime(),
        released?.releasedAt?.getTime(),
      );
      await store.release("999999");
      await store.release("not-an-id");
      assert.equal(await store.get("not-an-id"), null);
    });

    it("extends the expiry of an active row only", async () => {
      const row = await store.register(workspace());
      clock.advance(MINUTE);
      const later = new Date(clock.now().getTime() + 99 * MINUTE);
      assert.equal(await store.extend(row.id, later), true);
      // Extending is a use: eviction takes the least recently used first.
      assert.equal((await store.get(row.id))?.lastUsedAt.getTime(), clock.now().getTime());
      assert.equal((await store.get(row.id))?.expiresAt.getTime(), later.getTime());
      await store.release(row.id);
      assert.equal(await store.extend(row.id, new Date(0)), false);
      assert.equal(await store.extend("not-an-id", later), false);
      assert.equal((await store.get(row.id))?.expiresAt.getTime(), later.getTime());
    });

    it("says that a row is needed until everything that depends on it is released", async () => {
      const checkout = await store.register(workspace());
      assert.equal(await store.isNeeded(checkout.id), false);
      const process = await store.register(
        workspace({ kind: "process", locator: "4242", dependsOn: checkout.id }),
      );
      assert.equal(await store.isNeeded(checkout.id), true);
      await store.beginRelease(process.id, { staleAfterMs: 0 });
      assert.equal(await store.isNeeded(checkout.id), true, "it may still be there");
      await store.release(process.id);
      assert.equal(await store.isNeeded(checkout.id), false);
      assert.equal(await store.isNeeded("not-an-id"), false);
    });

    it("lists live rows oldest first and filters by host, kind and owner", async () => {
      const a = await store.register(workspace());
      clock.advance(10);
      const b = await store.register(workspace({ kind: "tempdir", host: "worker-b" }));
      clock.advance(10);
      const c = await store.register(workspace({ owner: { kind: "job", id: "41", lease: "2" } }));
      clock.advance(10);
      const gone = await store.register(workspace());
      await store.release(gone.id);

      const ids = async (filter?: Parameters<ResourceStore["list"]>[0]) =>
        (await store.list(filter)).map((row) => row.id);
      assert.deepEqual(await ids(), [a.id, b.id, c.id]);
      assert.deepEqual(await ids({ host: HOST }), [a.id, c.id]);
      assert.deepEqual(await ids({ kinds: ["tempdir"] }), [b.id]);
      assert.deepEqual(await ids({ owner: { kind: "job", id: "41" } }), [a.id, b.id, c.id]);
      assert.deepEqual(await ids({ owner: { kind: "job", id: "41", lease: "2" } }), [c.id]);
      assert.deepEqual(await ids({ states: ["released"] }), [gone.id]);
    });

    it("touch marks use and stops working once removal has begun", async () => {
      const row = await store.register(workspace());
      clock.advance(5000);
      const expiresAt = new Date(clock.now().getTime() + MINUTE);
      assert.equal(await store.touch(row.id, { expiresAt, sizeBytes: 1234 }), true);
      const touched = await store.get(row.id);
      assert.equal(touched?.lastUsedAt.getTime(), clock.now().getTime());
      assert.equal(touched?.expiresAt.getTime(), expiresAt.getTime());
      assert.equal(touched?.sizeBytes, 1234);
      assert.equal(touched?.version, 2);

      assert.equal(await store.touch(row.id), true, "a bare touch keeps expiry and size");
      assert.equal((await store.get(row.id))?.sizeBytes, 1234);

      await store.beginRelease(row.id, { staleAfterMs: MINUTE });
      assert.equal(await store.touch(row.id), false, "the caller must not use it any more");
    });

    it("records a holder, and only that holder can clear it", async () => {
      const row = await store.register(
        workspace({ owner: { kind: "thread", id: "octo-org/widgets#7" } }),
      );
      const first: OwnerRef = { kind: "job", id: "50", lease: "1" };
      const second: OwnerRef = { kind: "job", id: "50", lease: "2" };

      assert.equal(await store.hold(row.id, first), true);
      assert.deepEqual((await store.get(row.id))?.holder, first);

      // The first attempt lost its lease; the retry took the workspace over.
      assert.equal(await store.hold(row.id, second), true);
      assert.equal(await store.unhold(row.id, first), false, "a stale holder clears nothing");
      assert.deepEqual((await store.get(row.id))?.holder, second);

      assert.equal(await store.unhold(row.id, second), true);
      assert.equal((await store.get(row.id))?.holder, null);
      assert.equal(await store.unhold(row.id, second), false);
    });

    it("rejects a holder that holds no lease, and holding a row that is going away", async () => {
      const row = await store.register(workspace());
      await assert.rejects(
        store.hold(row.id, { kind: "thread", id: "octo-org/widgets#7" }),
        TypeError,
      );
      await store.beginRelease(row.id, { staleAfterMs: MINUTE });
      assert.equal(await store.hold(row.id, JOB), false);
    });

    it("beginRelease has exactly one winner", async () => {
      const row = await store.register(workspace());
      const results = await Promise.all(
        Array.from({ length: 12 }, () => store.beginRelease(row.id, { staleAfterMs: MINUTE })),
      );
      const winners = results.filter((result) => result !== null);
      assert.equal(winners.length, 1);
      assert.equal(winners[0]?.state, "releasing");
      assert.equal(winners[0]?.id, row.id);
    });

    it("lets another remover take over only after the first went quiet", async () => {
      const row = await store.register(workspace());
      assert.ok(await store.beginRelease(row.id, { staleAfterMs: MINUTE }));
      clock.advance(MINUTE - 1);
      assert.equal(await store.beginRelease(row.id, { staleAfterMs: MINUTE }), null);
      clock.advance(1);
      assert.ok(await store.beginRelease(row.id, { staleAfterMs: MINUTE }));
    });

    it("skips a planned release when the row changed since it was read", async () => {
      const row = await store.register(workspace());
      await store.touch(row.id);
      assert.equal(
        await store.beginRelease(row.id, { staleAfterMs: MINUTE, ifVersion: row.version }),
        null,
      );
      const fresh = await store.get(row.id);
      assert.ok(
        await store.beginRelease(row.id, { staleAfterMs: MINUTE, ifVersion: fresh?.version ?? -1 }),
      );
    });

    it("completes a release only from releasing, and keeps a note and a size", async () => {
      const row = await store.register(workspace());
      assert.equal(await store.completeRelease(row.id), false, "nobody took the removal yet");
      await store.beginRelease(row.id, { staleAfterMs: MINUTE });
      clock.advance(500);
      assert.equal(await store.completeRelease(row.id, { sizeBytes: 4096, note: "ok" }), true);
      const done = await store.get(row.id);
      assert.equal(done?.state, "released");
      assert.equal(done?.sizeBytes, 4096);
      assert.equal(done?.error, "ok");
      assert.equal(done?.releasedAt?.getTime(), clock.now().getTime());
      assert.equal(await store.completeRelease(row.id), false);
      assert.equal(await store.beginRelease(row.id, { staleAfterMs: 0 }), null);
    });

    it("records a failed removal and keeps the row for a retry", async () => {
      const row = await store.register(workspace());
      assert.equal(await store.failRelease(row.id, "too early"), false);
      await store.beginRelease(row.id, { staleAfterMs: MINUTE });
      clock.advance(1000);
      assert.equal(await store.failRelease(row.id, "EBUSY: file in use"), true);
      const failed = await store.get(row.id);
      assert.equal(failed?.state, "releasing");
      assert.equal(failed?.attempts, 1);
      assert.equal(failed?.error, "EBUSY: file in use");
      assert.equal(failed?.updatedAt.getTime(), clock.now().getTime(), "the retry clock restarts");
      assert.deepEqual(
        (await store.list()).map((item) => item.id),
        [row.id],
      );
    });

    it("forgets a row without a removal, with the reason", async () => {
      const row = await store.register(workspace({ host: "worker-gone" }));
      assert.equal(await store.forget(row.id, "host-gone"), true);
      const forgotten = await store.get(row.id);
      assert.equal(forgotten?.state, "released");
      assert.equal(forgotten?.error, "host-gone");
      assert.equal(await store.forget(row.id, "again"), false);
    });

    it("registering a dependent changes the needed row, defeating a planned removal", async () => {
      const cache = await store.register(
        workspace({ kind: "cache", owner: { kind: "host", id: HOST } }),
      );
      clock.advance(1000);
      const borrower = await store.register(workspace({ dependsOn: cache.id }));
      assert.equal(borrower.dependsOn, cache.id);
      const after = await store.get(cache.id);
      assert.equal(after?.version, cache.version + 1);
      assert.equal(after?.lastUsedAt.getTime(), clock.now().getTime());
      assert.equal(
        await store.beginRelease(cache.id, { staleAfterMs: MINUTE, ifVersion: cache.version }),
        null,
      );
    });

    it("refuses a dependency on a resource that is going away or does not exist", async () => {
      const cache = await store.register(workspace({ kind: "cache" }));
      await store.beginRelease(cache.id, { staleAfterMs: MINUTE });
      await assert.rejects(
        store.register(workspace({ dependsOn: cache.id })),
        ResourceUnavailableError,
      );
      await store.completeRelease(cache.id);
      await assert.rejects(
        store.register(workspace({ dependsOn: cache.id })),
        ResourceUnavailableError,
      );
      await assert.rejects(
        store.register(workspace({ dependsOn: "999999" })),
        ResourceUnavailableError,
      );
      assert.deepEqual(await store.list(), []);
    });

    it("records an intent with no locator, then attaches the locator and generation", async () => {
      const intent = await store.registerIntent({
        kind: "process",
        host: HOST,
        owner: JOB,
        marker: "run-7f3a",
      });
      assert.equal(intent.locator, "");
      assert.equal(intent.marker, "run-7f3a");
      assert.equal(intent.generation, undefined);
      assert.equal(intent.state, "active");
      assert.deepEqual(
        (await store.list()).map((row) => row.id),
        [intent.id],
        "the janitor sees an intent before anything was spawned",
      );

      await store.attach(intent.id, "4242", "started-100");
      const attached = await store.get(intent.id);
      assert.equal(attached?.locator, "4242");
      assert.equal(attached?.generation, "started-100");
      assert.equal(attached?.marker, "run-7f3a");

      await store.attach(intent.id, "4242", "started-100");
      assert.equal(
        (await store.get(intent.id))?.version,
        attached?.version,
        "attach is idempotent",
      );
    });

    it("lets many intents wait without a locator, and requires a marker", async () => {
      const a = await store.registerIntent({
        kind: "process",
        host: HOST,
        owner: JOB,
        marker: "m1",
      });
      const b = await store.registerIntent({
        kind: "process",
        host: HOST,
        owner: JOB,
        marker: "m2",
      });
      assert.notEqual(a.id, b.id);
      await assert.rejects(
        store.registerIntent({ kind: "process", host: HOST, owner: JOB, marker: " " }),
        TypeError,
      );
      await store.attach(a.id, "100", "g");
      await assert.rejects(store.attach(b.id, "100", "g"), ResourceConflictError);
      await assert.rejects(store.attach(b.id, "", "g"), TypeError);
    });

    it("does not attach to a row that is being removed", async () => {
      const intent = await store.registerIntent({
        kind: "process",
        host: HOST,
        owner: JOB,
        marker: "m",
      });
      await store.beginRelease(intent.id, { staleAfterMs: MINUTE });
      await store.attach(intent.id, "4242", "g");
      assert.equal((await store.get(intent.id))?.locator, "");
    });

    it("stores the generation given at registration", async () => {
      const row = await store.register(workspace({ generation: "marker-abc" }));
      assert.equal((await store.get(row.id))?.generation, "marker-abc");
      assert.equal((await store.register(workspace())).generation, undefined);
    });

    it("tracks when each host's janitor last ran", async () => {
      await store.heartbeatHost("worker-b");
      const started = (await store.listHosts())[0]?.lastSeenAt.getTime() ?? Number.NaN;
      clock.advance(MINUTE);
      await store.heartbeatHost("worker-a");
      await store.heartbeatHost("worker-b");
      const hosts = await store.listHosts();
      assert.deepEqual(
        hosts.map((host) => host.host),
        ["worker-a", "worker-b"],
      );
      assert.ok(hosts.every((host) => host.lastSeenAt.getTime() >= started));
      assert.ok(hosts.every((host) => host.diskBlocked === null));
    });

    it("reports a disk flag change exactly once", async () => {
      assert.equal(
        await store.setDiskBlocked(HOST, null),
        false,
        "unknown host, still not blocked",
      );
      assert.equal(await store.setDiskBlocked(HOST, "min-free-disk"), true);
      assert.equal(await store.setDiskBlocked(HOST, "min-free-disk"), false);
      assert.equal(await store.setDiskBlocked(HOST, "max-disk"), true);
      await store.heartbeatHost(HOST);
      assert.equal(
        (await store.listHosts())[0]?.diskBlocked,
        "max-disk",
        "a heartbeat keeps the flag",
      );
      assert.equal(await store.setDiskBlocked(HOST, null), true);
      assert.equal(await store.setDiskBlocked(HOST, null), false);
    });

    it("announces a blocked disk once however many workers notice together", async () => {
      await store.heartbeatHost(HOST);
      const results = await Promise.all(
        Array.from({ length: 10 }, () => store.setDiskBlocked(HOST, "min-free-disk")),
      );
      assert.equal(results.filter(Boolean).length, 1);
    });
  });
}
