import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { launchWith } from "../../src/supervisor/launch.js";
import type { OperatorNotice, SupervisorOptions } from "../../src/supervisor/launch.js";
import {
  DEFAULT_DRAIN_DEADLINE_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  drainOverdue,
  isSilent,
  runGenerationHeartbeat,
  silentForMs,
} from "../../src/supervisor/liveness.js";
import type { ProbeResult } from "../../src/supervisor/probe.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { FakeProcessHost } from "./fakeProcessHost.js";
import { MemoryGenerationStore } from "./memoryStores.js";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const at = (ms: number): Date => new Date(ms);

describe("liveness rules", () => {
  const live = { state: "live", heartbeatAt: at(1000), stateChangedAt: at(500) } as const;

  it("measures silence from the last check-in, or from the state change when that is later", () => {
    assert.equal(silentForMs(live, at(4000)), 3000);
    assert.equal(silentForMs({ heartbeatAt: null, stateChangedAt: at(500) }, at(4000)), 3500);
    assert.equal(silentForMs({ heartbeatAt: at(100), stateChangedAt: at(500) }, at(4000)), 3500);
  });

  it("calls a live generation silent only after a whole timeout", () => {
    assert.equal(isSilent(live, at(1999), 1000), false);
    assert.equal(isSilent(live, at(2000), 1000), true);
    assert.equal(isSilent(live, at(1000 + DEFAULT_HEARTBEAT_TIMEOUT_MS - 1)), false);
    assert.equal(isSilent(live, at(1000 + DEFAULT_HEARTBEAT_TIMEOUT_MS)), true);
  });

  it("never calls a generation that is not live silent, and treats an unusable limit as off", () => {
    for (const state of ["starting", "probing", "draining", "exited", "rejected"] as const) {
      assert.equal(isSilent({ ...live, state }, at(9_000_000), 1000), false, state);
    }
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(isSilent(live, at(9_000_000), limit), false, String(limit));
      const draining = { state: "draining", stateChangedAt: at(0) } as const;
      assert.equal(drainOverdue(draining, at(9_000_000_000), limit), false, String(limit));
    }
  });

  it("calls a drain overdue from the row's own state change", () => {
    const draining = { state: "draining", stateChangedAt: at(1000) } as const;
    assert.equal(drainOverdue(draining, at(1999), 1000), false);
    assert.equal(drainOverdue(draining, at(2000), 1000), true);
    assert.equal(drainOverdue(draining, at(1000 + DEFAULT_DRAIN_DEADLINE_MS)), true);
    assert.equal(drainOverdue({ ...draining, state: "live" }, at(9_000_000), 1000), false);
  });
});

describe("runGenerationHeartbeat", () => {
  it("keeps checking in, through a failed check-in, until it is stopped", async () => {
    const clock = new FakeClock();
    const store = new MemoryGenerationStore(clock);
    const log = new MemoryLogger();
    const row = await store.create({ supervisor: "main", host: "host-a", version: "1" });
    const stop = new AbortController();
    const done = runGenerationHeartbeat(
      { store, generationId: row.id, clock, log },
      stop.signal,
      1000,
    );
    await flush();
    const first = (await store.get(row.id))?.heartbeatAt?.getTime();
    assert.equal(first, clock.now().getTime());

    store.failNextCheckIn = new Error("database away");
    clock.advance(1000);
    await flush();
    assert.equal((await store.get(row.id))?.heartbeatAt?.getTime(), first, "the failed one");
    assert.deepEqual(log.names(), ["generation.checkin.failed"]);

    clock.advance(1000);
    await flush();
    assert.equal((await store.get(row.id))?.heartbeatAt?.getTime(), clock.now().getTime());

    stop.abort();
    await done;
    assert.equal(clock.pendingTimers, 0, "no timer is left behind");
  });
});

function setup(overrides: Partial<SupervisorOptions> = {}) {
  const clock = new FakeClock();
  const generations = new MemoryGenerationStore(clock);
  const processes = new FakeProcessHost();
  const log = new MemoryLogger();
  const notices: OperatorNotice[] = [];
  const probes: ProbeResult[] = [];
  const supervisor = new Supervisor(
    {
      processes,
      generations,
      clock,
      log,
      triggers: [],
      launcher: launchWith({ command: "node", args: ["worker.js"], cwd: ".", env: {} }),
      version: () => Promise.resolve("1.0.0"),
      probe: { probe: () => Promise.resolve(probes.shift() ?? { ok: true }) },
      notifier: {
        notify(notice) {
          notices.push(notice);
          return Promise.reject(new Error("webhook down"));
        },
      },
    },
    {
      supervisor: "main",
      host: "host-a",
      pollMs: 100,
      restartBaseMs: 1000,
      restartMaxMs: 4000,
      heartbeatTimeoutMs: 5000,
      drainDeadlineMs: 60_000,
      ...overrides,
    },
  );
  const stateOf = async (id: string) => (await generations.get(id))?.state;
  const count = (name: string) => log.names().filter((event) => event === name).length;
  return { clock, generations, processes, log, notices, probes, supervisor, stateOf, count };
}

describe("supervisor: a live generation must keep heartbeating", () => {
  it("leaves a live generation alone while it checks in", async () => {
    const t = setup();
    await t.supervisor.start();
    for (let i = 0; i < 20; i += 1) {
      t.clock.advance(4000);
      await t.generations.checkIn("1");
      await t.supervisor.step();
    }
    assert.equal(t.processes.spawned.length, 1);
    assert.deepEqual(t.supervisor.snapshot(), { live: "1", draining: [] });
    assert.equal(t.count("supervisor.generation.unresponsive"), 0);
  });

  it("replaces a live generation that stopped heartbeating, without killing it", async () => {
    const t = setup();
    await t.supervisor.start();
    const wedged = t.processes.last();
    await t.generations.checkIn("1");
    t.clock.advance(4999);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 1, "not before the timeout");

    t.clock.advance(1);
    await t.supervisor.step();
    assert.equal(await t.stateOf("2"), "live");
    assert.equal(await t.stateOf("1"), "draining");
    assert.equal(wedged.killed, false);
    assert.equal(wedged.running, true, "the process is still there; only exit used to be watched");
    assert.equal(t.count("supervisor.generation.unresponsive"), 1);
    assert.deepEqual(t.supervisor.snapshot(), { live: "2", draining: ["1"] });

    // The fresh generation gets a full timeout of its own.
    t.clock.advance(4999);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 2);
  });

  it("keeps the silent generation live when its replacement is rejected, and backs off", async () => {
    const t = setup();
    await t.supervisor.start();
    t.clock.advance(5000);
    t.probes.push({ ok: false, reason: "migrations are not compatible" });
    await t.supervisor.step();
    assert.equal(await t.stateOf("2"), "rejected");
    assert.deepEqual(t.supervisor.snapshot(), { live: "1", draining: [] });

    await t.supervisor.step();
    t.clock.advance(999);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 2, "no new attempt before the restart delay");
    t.clock.advance(1);
    await t.supervisor.step();
    assert.equal(await t.stateOf("3"), "live");
    assert.equal(await t.stateOf("1"), "draining");
  });

  it("does not watch the heartbeat when the timeout is switched off", async () => {
    const t = setup({ heartbeatTimeoutMs: Number.POSITIVE_INFINITY });
    await t.supervisor.start();
    t.clock.advance(10 * DEFAULT_HEARTBEAT_TIMEOUT_MS);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 1);
  });
});

describe("supervisor: a drain has a deadline", () => {
  /** Starts generation 1, lets it go silent, and replaces it: 1 is draining, 2 is live. */
  async function draining(overrides: Partial<SupervisorOptions> = {}) {
    const t = setup(overrides);
    await t.supervisor.start();
    const old = t.processes.last();
    t.clock.advance(5000);
    await t.supervisor.step();
    assert.equal(await t.stateOf("1"), "draining");
    const keepLive = async (): Promise<void> => {
      await t.generations.checkIn("2");
    };
    return { ...t, old, keepLive };
  }

  it("tells the operator once when a drain passes the deadline, and kills nothing", async () => {
    const t = await draining();
    t.clock.advance(59_999);
    await t.keepLive();
    await t.supervisor.step();
    assert.equal(t.notices.length, 0, "not before the deadline");

    for (let i = 0; i < 5; i += 1) {
      t.clock.advance(1000);
      await t.keepLive();
      await t.supervisor.step();
    }
    assert.deepEqual(
      t.notices.map((n) => [n.kind, n.generationId, n.liveGenerationId]),
      [["drain-overdue", "1", "2"]],
    );
    assert.match(t.notices[0]?.reason ?? "", /left running/u);
    assert.equal(t.count("supervisor.generation.drain-overdue"), 1);
    assert.equal(t.count("supervisor.notice.failed"), 1, "a failed delivery is not sent again");
    assert.equal(t.old.killed, false);
    assert.equal(await t.stateOf("1"), "draining");

    // It can still finish by itself afterwards.
    t.old.exit(0);
    await flush();
    await t.supervisor.step();
    assert.equal(await t.stateOf("1"), "exited");
    assert.equal(t.notices.length, 1);
  });

  it("says nothing about a drain that finished in time", async () => {
    const t = await draining();
    t.old.exit(0);
    await flush();
    t.clock.advance(120_000);
    await t.keepLive();
    await t.supervisor.step();
    assert.equal(t.notices.length, 0);
    assert.equal(await t.stateOf("1"), "exited");
  });

  it("also kills its own worker only when configured to", async () => {
    const t = await draining({ killAfterDrainDeadline: true });
    t.clock.advance(60_000);
    await t.keepLive();
    await t.supervisor.step();
    assert.equal(t.old.killed, true);
    const record = await t.generations.get("1");
    assert.equal(record?.state, "exited");
    assert.match(record?.reason ?? "", /drain deadline/u);
    assert.equal(t.notices.length, 1);
    assert.match(t.notices[0]?.reason ?? "", /was stopped/u);
    assert.equal(t.count("supervisor.generation.killed"), 1);
    assert.deepEqual(t.supervisor.snapshot(), { live: "2", draining: [] });
  });

  it("never kills an adopted worker, even when configured to kill", async () => {
    const t = setup({ killAfterDrainDeadline: true });
    const left = await t.generations.create({ supervisor: "main", host: "host-a", version: "0.9" });
    await t.generations.transition(left.id, "starting", "probing", { pid: 77 });
    await t.generations.transition(left.id, "probing", "live");
    t.processes.foreign.add(77);
    await t.supervisor.start();
    assert.equal(await t.stateOf(left.id), "draining");

    t.clock.advance(60_000);
    await t.generations.checkIn("2");
    await t.supervisor.step();
    await t.supervisor.step();
    assert.deepEqual(t.processes.killedTrees, []);
    assert.equal(await t.stateOf(left.id), "draining");
    assert.equal(t.notices.length, 1);
    assert.match(t.notices[0]?.reason ?? "", /left running/u);
  });
});
