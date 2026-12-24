// The behaviour every generation store and reload-request store must have.
// The in-memory fakes and the Postgres stores run this same suite, so a test
// that uses a fake is a statement about the real store too.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { GenerationStore, ReloadRequestStore } from "../../src/supervisor/store.js";

/** The stores under test. Called once per test; the stores may share a database. */
export interface ContractStores {
  readonly generations: GenerationStore;
  readonly reloads: ReloadRequestStore;
}

const FAR_FUTURE = new Date("2999-01-01T00:00:00.000Z");
const FAR_PAST = new Date("2000-01-01T00:00:00.000Z");

let counter = 0;
/** A supervisor name no other test uses, so tests sharing a database stay independent. */
function freshName(): string {
  counter += 1;
  return `sup-${String(process.pid)}-${String(counter)}`;
}

/** Registers the contract tests under `label`. */
export function storeContract(label: string, open: () => ContractStores): void {
  describe(`${label}: generation store contract`, () => {
    it("creates a generation in state starting, before any process exists", async () => {
      const { generations } = open();
      const supervisor = freshName();
      const created = await generations.create({ supervisor, host: "host-a", version: "1.0.0" });
      assert.equal(created.state, "starting");
      assert.equal(created.pid, null);
      assert.equal(created.health, null);
      assert.equal(created.finishedAt, null);
      assert.deepEqual(await generations.get(created.id), created);
    });

    it("moves a generation only when the stored state matches (compare-and-set)", async () => {
      const { generations } = open();
      const created = await generations.create({
        supervisor: freshName(),
        host: "h",
        version: "1",
      });
      assert.equal(
        await generations.transition(created.id, "starting", "probing", { pid: 4242 }),
        true,
      );
      // A second writer acting on the stale `starting` read loses and writes nothing.
      assert.equal(await generations.transition(created.id, "starting", "rejected"), false);
      const stored = await generations.get(created.id);
      assert.equal(stored?.state, "probing");
      assert.equal(stored?.pid, 4242);
      assert.equal(stored?.finishedAt, null);
    });

    it("refuses a move the state machine does not allow", async () => {
      const { generations } = open();
      const created = await generations.create({
        supervisor: freshName(),
        host: "h",
        version: "1",
      });
      await assert.rejects(() => generations.transition(created.id, "starting", "live"));
      await assert.rejects(() => generations.transition(created.id, "exited", "live"));
      assert.equal((await generations.get(created.id))?.state, "starting");
    });

    it("stamps the finish time, exit code and reason on a terminal state", async () => {
      const { generations } = open();
      const created = await generations.create({
        supervisor: freshName(),
        host: "h",
        version: "1",
      });
      await generations.transition(created.id, "starting", "probing", { pid: 7 });
      await generations.transition(created.id, "probing", "rejected", {
        exitCode: 3,
        reason: "health check failed: config",
      });
      const stored = await generations.get(created.id);
      assert.equal(stored?.state, "rejected");
      assert.equal(stored?.exitCode, 3);
      assert.equal(stored?.reason, "health check failed: config");
      assert.equal(stored?.pid, 7);
      assert.ok(stored?.finishedAt instanceof Date);
    });

    it("accepts a health report only before the generation is live", async () => {
      const { generations } = open();
      const created = await generations.create({
        supervisor: freshName(),
        host: "h",
        version: "1",
      });
      const early = { ok: false, checks: [{ name: "config", ok: false, detail: "early" }] };
      const report = { ok: true, checks: [{ name: "config", ok: true }] };
      // A fast worker may report before the supervisor recorded the spawn.
      assert.equal(await generations.reportHealth(created.id, early), true);
      await generations.transition(created.id, "starting", "probing");
      assert.equal(await generations.reportHealth(created.id, report), true);
      assert.deepEqual((await generations.get(created.id))?.health, report);
      await generations.transition(created.id, "probing", "live");
      const late = { ok: false, checks: [{ name: "config", ok: false, detail: "late" }] };
      assert.equal(await generations.reportHealth(created.id, late), false);
      assert.deepEqual((await generations.get(created.id))?.health, report);
    });

    it("check-in returns the state and records a heartbeat", async () => {
      const { generations } = open();
      const created = await generations.create({
        supervisor: freshName(),
        host: "h",
        version: "1",
      });
      assert.equal(created.heartbeatAt, null);
      assert.equal(await generations.checkIn(created.id), "starting");
      assert.ok((await generations.get(created.id))?.heartbeatAt instanceof Date);
    });

    it("treats an unknown or malformed id as not found", async () => {
      const { generations } = open();
      for (const id of ["999999999", "not-a-number", "", "1; DROP TABLE worker_generation"]) {
        assert.equal(await generations.get(id), null);
        assert.equal(await generations.checkIn(id), null);
        assert.equal(await generations.transition(id, "starting", "probing"), false);
        assert.equal(await generations.reportHealth(id, { ok: true, checks: [] }), false);
      }
    });

    it("ignores a health report for a finished generation", async () => {
      const { generations } = open();
      const created = await generations.create({
        supervisor: freshName(),
        host: "h",
        version: "1",
      });
      await generations.transition(created.id, "starting", "rejected");
      const report = { ok: true, checks: [{ name: "config", ok: true }] };
      assert.equal(await generations.reportHealth(created.id, report), false);
      assert.equal((await generations.get(created.id))?.health, null);
    });

    it("lists newest first, filtered by supervisor and state", async () => {
      const { generations } = open();
      const supervisor = freshName();
      const first = await generations.create({ supervisor, host: "h", version: "1" });
      const second = await generations.create({ supervisor, host: "h", version: "2" });
      await generations.create({ supervisor: freshName(), host: "h", version: "9" });
      await generations.transition(first.id, "starting", "rejected");

      const all = await generations.list({ supervisor });
      assert.deepEqual(
        all.map((row) => row.id),
        [second.id, first.id],
      );
      const active = await generations.list({ supervisor, states: ["starting", "probing"] });
      assert.deepEqual(
        active.map((row) => row.id),
        [second.id],
      );
      assert.equal((await generations.list({ supervisor, limit: 1 })).length, 1);
    });

    it("prunes only finished generations older than the cutoff", async () => {
      const { generations } = open();
      const supervisor = freshName();
      const finished = await generations.create({ supervisor, host: "h", version: "1" });
      const running = await generations.create({ supervisor, host: "h", version: "2" });
      await generations.transition(finished.id, "starting", "rejected");

      assert.equal(await generations.pruneFinished(FAR_PAST, 100), 0);
      assert.ok((await generations.pruneFinished(FAR_FUTURE, 100)) >= 1);
      assert.equal(await generations.get(finished.id), null);
      assert.equal((await generations.get(running.id))?.state, "starting");
    });
  });

  describe(`${label}: reload request store contract`, () => {
    it("keeps a request pending until it is completed, oldest first", async () => {
      const { reloads } = open();
      const supervisor = freshName();
      const first = await reloads.request({ supervisor, requestedBy: "alice" });
      const second = await reloads.request({ supervisor, requestedBy: "bob" });
      await reloads.request({ supervisor: freshName(), requestedBy: "alice" });
      assert.equal(first.completedAt, null);
      assert.equal(first.outcome, null);

      const pending = await reloads.pending(supervisor);
      assert.deepEqual(
        pending.map((row) => row.id),
        [first.id, second.id],
      );
      // Reading does not consume: a supervisor that crashes after reading sees them again.
      assert.equal((await reloads.pending(supervisor)).length, 2);
    });

    it("completes a request exactly once", async () => {
      const { reloads } = open();
      const supervisor = freshName();
      const made = await reloads.request({ supervisor, requestedBy: "alice" });
      const done = { outcome: "promoted", generationId: "12", detail: null } as const;
      assert.equal(await reloads.complete([made.id], done), 1);
      assert.equal(
        await reloads.complete([made.id], { outcome: "rejected", generationId: null, detail: "x" }),
        0,
      );
      const stored = await reloads.get(made.id);
      assert.equal(stored?.outcome, "promoted");
      assert.equal(stored?.generationId, "12");
      assert.ok(stored?.completedAt instanceof Date);
      assert.deepEqual(await reloads.pending(supervisor), []);
    });

    it("ignores unknown and malformed ids", async () => {
      const { reloads } = open();
      const done = { outcome: "rejected", generationId: null, detail: "why" } as const;
      assert.equal(await reloads.complete([], done), 0);
      assert.equal(await reloads.complete(["999999999", "nope"], done), 0);
      assert.equal(await reloads.get("nope"), null);
    });

    it("prunes only completed requests older than the cutoff", async () => {
      const { reloads } = open();
      const supervisor = freshName();
      const completed = await reloads.request({ supervisor, requestedBy: "alice" });
      const open_ = await reloads.request({ supervisor, requestedBy: "alice" });
      await reloads.complete([completed.id], {
        outcome: "promoted",
        generationId: null,
        detail: null,
      });

      assert.equal(await reloads.pruneCompleted(FAR_PAST, 100), 0);
      assert.ok((await reloads.pruneCompleted(FAR_FUTURE, 100)) >= 1);
      assert.equal(await reloads.get(completed.id), null);
      assert.notEqual(await reloads.get(open_.id), null);
    });
  });
}
