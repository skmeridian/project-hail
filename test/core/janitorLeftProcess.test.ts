// A process that could not be ended when its run was over. The rows are those
// a worker writes: both halves of a checkout belong to the job, each process to
// its own run, the process depends on the agent's half and that one on the
// host's half.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JanitorReport } from "../../src/core/janitorRun.js";
import { runJanitor } from "../../src/core/janitorRun.js";
import type { ProcessControl } from "../../src/core/processRemover.js";
import { processRemover, starterLives, starterNote } from "../../src/core/processRemover.js";
import type { OwnerRef } from "../../src/core/resources.js";
import { exists, useTempRoot } from "../util/fsRemove.support.js";
import type { World } from "./janitorRun.support.js";
import { DAY, HOST, HOUR, makeWorld, outcome } from "./janitorRun.support.js";

const JOB: OwnerRef = { kind: "job", id: "41", lease: "1" };
const run = (id: string): OwnerRef => ({ kind: "run", id });
const WORKER = 700;

describe("runJanitor: a process that was left in a checkout", () => {
  const temp = useTempRoot("gc-left");

  /** Processes by id. One in `stubborn` survives every attempt to end it. */
  const processes = (...pids: number[]) => {
    const live = new Set(pids);
    const stubborn = new Set<number>();
    const control: ProcessControl = {
      inspect: (pid) =>
        Promise.resolve(live.has(pid) ? { pid, generation: `g${String(pid)}` } : null),
      findByMarker: () => Promise.resolve([]),
      killTree: (pid) => {
        if (!stubborn.has(pid)) live.delete(pid);
        return Promise.resolve();
      },
    };
    return { live, stubborn, control };
  };

  const checkout = async (world: World) => {
    const host = await world.workspace("host-half", JOB);
    const agent = await world.workspace("agent-half", JOB, 100, host.id);
    const child = (pid: number, owner: OwnerRef, expiresAt = new Date(Date.now() + 30 * DAY)) =>
      world.store.register({
        ...{ kind: "process", locator: String(pid), generation: `g${String(pid)}`, host: HOST },
        ...{ owner, expiresAt, dependsOn: agent.id },
        meta: starterNote({ pid: WORKER, generation: `g${String(WORKER)}` }),
      });
    /** Whether both halves are still there; never only one. */
    const there = async (): Promise<boolean> => {
      const halves = [await exists(agent.locator), await exists(host.locator)];
      assert.equal(halves[0], halves[1]);
      return halves[0] === true;
    };
    /** What a worker does with a checkout it leaves behind: its time is up at once. */
    const giveUp = async (): Promise<void> => {
      for (const { id } of [agent, host]) await world.store.extend(id, world.now());
    };
    return { child, there, giveUp };
  };

  const pass = (world: World, control: ProcessControl): Promise<JanitorReport> =>
    runJanitor(
      world.deps({
        removers: { process: processRemover(control) },
        starterLives: (row) => starterLives(control, row, world.now()),
      }),
    );

  it("keeps the checkout of a lost run while its process lives, and removes it once it is gone", async () => {
    const world = await makeWorld(temp);
    const { child, there } = await checkout(world);
    const { live, stubborn, control } = processes(4242);
    stubborn.add(4242);
    await child(4242, run("run-1"));
    world.leases.set(run("run-1"));
    world.runs.abandoned.add("run-1");
    world.advance(HOUR);

    assert.ok((await pass(world, control)).items.some(({ status }) => status === "failed"));
    assert.equal(await there(), true, "the run is lost, the process is not");
    // At once, while the next attempt to end it waits, and on later attempts.
    for (const later of [0, DAY, DAY]) {
      world.advance(later);
      await pass(world, control);
      assert.equal(await there(), true);
    }
    live.delete(4242);
    world.advance(DAY);
    await pass(world, control);
    assert.equal(await there(), false);
    await world.destroy();
  });

  it("keeps it while the process list cannot be read", async () => {
    const world = await makeWorld(temp);
    const { child, there } = await checkout(world);
    const { control } = processes(4242);
    await child(4242, run("run-1"));
    world.advance(HOUR);
    const unreadable = { ...control, inspect: () => Promise.reject(new Error("no process list")) };
    await pass(world, unreadable);
    assert.equal(await there(), true);
    await world.destroy();
  });

  it("waits for every process that was left, whichever ends last", async () => {
    for (const last of [1001, 1002]) {
      const world = await makeWorld(temp);
      const { child, there } = await checkout(world);
      const { live, stubborn, control } = processes(1001, 1002);
      stubborn.add(last);
      await child(1001, run("run-1"));
      await child(1002, run("run-2"));
      world.advance(HOUR);
      await pass(world, control);
      assert.deepEqual([...live], [last]);
      assert.equal(await there(), true);
      world.advance(DAY);
      live.delete(last);
      await pass(world, control);
      assert.equal(await there(), false);
      await world.destroy();
    }
  });

  it("ends the process at its row's expiry, also under a worker that still runs", async () => {
    const world = await makeWorld(temp);
    const { child, there, giveUp } = await checkout(world);
    await giveUp();
    const { live, control } = processes(4242, WORKER);
    await child(4242, run("run-1"), new Date(Date.now() + 2 * HOUR));
    world.advance(HOUR);
    await pass(world, control);
    assert.deepEqual([live.has(4242), await there()], [true, true], "the worker ends it itself");
    world.advance(2 * HOUR);
    const report = await pass(world, control);
    assert.deepEqual([live.has(4242), await there()], [false, false]);
    assert.ok(outcome(report).includes("done expired 4242"));
    const logged = world.events.filter(
      ({ name, fields }) =>
        name === "gc.release" && fields["reason"] === "expired" && fields["status"] === "done",
    );
    assert.equal(logged.length, 3, "the process, then both halves");
    await world.destroy();
  });
});
