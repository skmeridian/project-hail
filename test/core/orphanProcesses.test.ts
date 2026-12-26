import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { endOrphanProcesses } from "../../src/core/orphanProcesses.js";
import type { OrphanDeps } from "../../src/core/orphanProcesses.js";
import { starterNote } from "../../src/core/processRemover.js";
import type { ProcessControl } from "../../src/core/processRemover.js";
import type { OwnerRef } from "../../src/core/resources.js";
import { ownerKey } from "../../src/core/resources.js";
import { makeWorkerId, pidOfWorkerId } from "../../src/core/worker.js";
import { MemoryResourceStore } from "../fakes/resourceStore.js";

const HOST = "host-a";
const MINUTE = 60_000;
const AGENT = 4242;
const WORKER = 4000;
const SELF = 5000;
const RUN: OwnerRef = { kind: "run", id: "run-1" };

describe("ending the processes of a dead worker", () => {
  /** The process table: start time by process id. */
  let table: Map<number, string>;
  let killed: number[];
  let live: Set<string>;
  let workers: Map<string, string>;
  /** Runs that the lease rules would end at the next look. */
  let silent: Set<string>;
  let order: string[];
  let clock: number;
  let store: MemoryResourceStore;
  let events: Record<string, unknown>[];
  let deps: OrphanDeps;

  const inspect = (pid: number) => {
    const generation = table.get(pid);
    return Promise.resolve(generation === undefined ? null : { pid, generation });
  };
  const control: ProcessControl = {
    inspect,
    findByMarker: () => Promise.resolve([]),
    killTree: (pid) => {
      order.push(`kill ${String(pid)}`);
      killed.push(pid);
      table.delete(pid);
      return Promise.resolve();
    },
  };
  const agent = async (owner = RUN, host = HOST): Promise<string> => {
    const row = await store.registerIntent({ kind: "process", host, owner, marker: "invented" });
    await store.attach(row.id, String(AGENT), "ticks:100");
    return row.id;
  };
  const pass = () => endOrphanProcesses(deps);

  beforeEach(() => {
    table = new Map([
      [AGENT, "ticks:100"],
      [WORKER, "ticks:50"],
      [SELF, "ticks:70"],
    ]);
    [killed, order, events] = [[], [], []];
    live = new Set([ownerKey(RUN)]);
    workers = new Map([[ownerKey(RUN), makeWorkerId(HOST, WORKER, "gen")]]);
    silent = new Set();
    clock = Date.parse("2026-01-01T00:00:00Z");
    store = new MemoryResourceStore(() => new Date(clock));
    deps = {
      ...{ host: HOST, store, control, now: () => new Date(clock) },
      ...{ runLostAfterMs: 5 * MINUTE, graceMs: 2 * MINUTE },
      leases: {
        liveOwners: (owners) =>
          Promise.resolve(owners.filter((owner) => live.has(ownerKey(owner)))),
        workersOf: () => Promise.resolve(workers),
      },
      runs: {
        markLost: (seconds) => {
          assert.equal(seconds, 300);
          for (const key of silent) live.delete(key);
          return Promise.resolve([...silent]);
        },
        endLost: (id) => {
          order.push(`lost ${id}`);
          live.delete(ownerKey({ kind: "run", id }));
          return Promise.resolve();
        },
      },
      log: { event: (name, fields) => events.push({ name, ...fields }) },
    };
  });

  it("leaves the agent of a worker that runs, and asks nothing without agents", async () => {
    assert.deepEqual(await pass(), { ended: 0, failed: 0 });
    await agent();
    clock += 60 * MINUTE;
    assert.deepEqual(await pass(), { ended: 0, failed: 0 });
    assert.deepEqual([killed, events], [[], []]);
  });

  it("ends the agent at once when its worker is gone from this host, the run first", async () => {
    const id = await agent();
    table.delete(WORKER);
    assert.deepEqual(await pass(), { ended: 1, failed: 0 });
    assert.deepEqual(order, ["lost run-1", `kill ${String(AGENT)}`]);
    assert.equal((await store.get(id))?.state, "released");
    assert.deepEqual(events, [
      {
        ...{ name: "process.orphan", pid: String(AGENT), owner: "run:run-1" },
        ...{ reason: "worker-gone", status: "released" },
      },
    ]);
    assert.deepEqual(await pass(), { ended: 0, failed: 0 });
  });

  const startedBy = async (generation: string, expiresAt: Date): Promise<string> => {
    const meta = starterNote({ pid: WORKER, generation });
    const row = await store.registerIntent({
      ...{ kind: "process", host: HOST, owner: RUN, marker: "invented", meta, expiresAt },
    });
    await store.attach(row.id, String(AGENT), "ticks:100");
    return row.id;
  };

  it("leaves the agent of a worker that runs, also when its lease ran out, until the row expires", async () => {
    const id = await startedBy("ticks:50", new Date(clock + 60 * MINUTE));
    silent.add(ownerKey(RUN));
    workers.clear();
    clock += 10 * MINUTE;
    assert.deepEqual(await pass(), { ended: 0, failed: 0 });
    const broken = { ...control, inspect: () => Promise.reject(new Error("no list")) };
    assert.deepEqual(await endOrphanProcesses({ ...deps, control: broken }), {
      ...{ ended: 0, failed: 0 },
    });
    assert.equal((await store.get(id))?.state, "active");
    assert.deepEqual(events, []);
    clock += 50 * MINUTE;
    assert.deepEqual(await pass(), { ended: 1, failed: 0 });
    assert.equal(events[0]?.["reason"], "expired", "nobody takes it for a crash");
  });

  it("ends the agent of a run that was taken back when its worker's id belongs to another process", async () => {
    await startedBy("ticks:40", new Date(clock + 60 * MINUTE));
    clock += 10 * MINUTE;
    silent.add(ownerKey(RUN));
    assert.deepEqual(await pass(), { ended: 1, failed: 0 });
    assert.deepEqual(killed, [AGENT]);
    assert.equal(events[0]?.["reason"], "owner-gone");
  });

  it("gives a row without a live owner its grace period", async () => {
    await agent();
    live.clear();
    clock += MINUTE;
    assert.deepEqual(await pass(), { ended: 0, failed: 0 });
    clock += MINUTE;
    assert.deepEqual(await pass(), { ended: 1, failed: 0 });
  });

  it("never kills a process that has the id of the agent and another start time", async () => {
    await agent();
    table.set(AGENT, "ticks:999");
    table.delete(WORKER);
    await pass();
    assert.deepEqual([killed, order], [[], []], "the lease has not run out: nothing is judged");
    live.clear();
    clock += 10 * MINUTE;
    await pass();
    assert.deepEqual(killed, [], "the row goes, the stranger stays");
  });

  it("takes every doubt about the worker for a running one", async () => {
    await agent();
    const key = ownerKey(RUN);
    const gone = makeWorkerId(HOST, WORKER, "gen");
    table.delete(WORKER);
    const doubts: Record<string, () => void> = {
      "this worker": () => workers.set(key, makeWorkerId(HOST, SELF, "gen")),
      "another host": () => workers.set(key, makeWorkerId("host-b", WORKER, "gen")),
      "process 1 of a container": () => workers.set(key, makeWorkerId(HOST, 1, "gen")),
      "an unknown id": () => workers.set(key, "something"),
      "no claim": () => workers.delete(key),
      "an agent that is not in this process table": () => table.delete(AGENT),
      "a process table that cannot be read": () => {
        deps = { ...deps, control: { ...control, inspect: () => Promise.reject(new Error()) } };
      },
    };
    for (const [name, arrange] of Object.entries(doubts)) {
      workers.set(key, gone);
      table.set(AGENT, "ticks:100");
      arrange();
      assert.deepEqual(await pass(), { ended: 0, failed: 0 }, name);
    }
    assert.deepEqual([killed, order], [[], []]);
  });

  it("never looks at a process of another host, and ends nothing when leases cannot be read", async () => {
    await agent(RUN, "host-b");
    table.delete(WORKER);
    assert.deepEqual(await pass(), { ended: 0, failed: 0 });
    await agent();
    const leases = { ...deps.leases, liveOwners: () => Promise.reject(new Error("unreachable")) };
    await assert.rejects(endOrphanProcesses({ ...deps, leases }), /unreachable/u);
    assert.deepEqual(killed, []);
  });

  it("reports a process that would not end, and leaves its row for the cleaning pass", async () => {
    const id = await agent();
    table.delete(WORKER);
    deps = { ...deps, control: { ...control, killTree: () => Promise.resolve() } };
    assert.deepEqual(await pass(), { ended: 0, failed: 1 });
    assert.equal((await store.get(id))?.state, "releasing");
    assert.match(String(events.at(-1)?.["error"]), /still running/u);
  });

  it("reads the process id of a worker of this host only", () => {
    assert.equal(pidOfWorkerId("host-a:4000:abc", HOST), 4000);
    for (const id of [
      "host-b:4000:abc",
      "host-a:1:abc",
      "host-a:0:abc",
      "host-a:4000",
      "host-a:x:y",
    ])
      assert.equal(pidOfWorkerId(id, HOST), null, id);
  });
});
