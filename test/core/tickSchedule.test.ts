import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ASK_EVERY_MS, runDueTasks, startDueWork } from "../../src/core/tickSchedule.js";
import type { ScheduledTask, TickSchedule } from "../../src/core/tickSchedule.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("runDueTasks", () => {
  const ran: string[] = [];
  const task = (id: string, run: () => void = () => undefined): ScheduledTask => ({
    everyMs: 1000,
    task: {
      id,
      needs: [],
      run: () => {
        ran.push(id);
        run();
        return Promise.resolve({ summary: "done" });
      },
    },
  });
  const run = async (
    tasks: ScheduledTask[],
    take: TickSchedule["take"],
    stop = new AbortController(),
  ) => {
    ran.splice(0);
    const log = new MemoryLogger();
    const schedule = { take, record: () => Promise.resolve() };
    await runDueTasks(tasks, schedule, {
      ...{ capabilities: new Set<never>(), clock: new FakeClock(), log, signal: stop.signal },
    });
    return log.events.map(({ name }) => name);
  };

  it("runs what is due, and goes on after a task that failed", async () => {
    const failing = task("b", () => {
      throw new Error("invented");
    });
    const events = await run([task("a"), failing, task("c"), task("d")], (id) =>
      Promise.resolve(id !== "a"),
    );
    assert.deepEqual(ran, ["b", "c", "d"]);
    assert.deepEqual(events, ["tick.failed", "tick.done", "tick.done"]);
  });

  it("begins nothing when the schedule cannot be read, and does not reject", async () => {
    const events = await run([task("a"), task("b")], () => Promise.reject(new Error("down")));
    assert.deepEqual([ran, events], [[], ["tick.not-scheduled"]]);
  });

  it("runs what is not due when told to, and counts it as begun", async () => {
    ran.splice(0);
    const begun: string[] = [];
    const schedule: TickSchedule = {
      take: () => assert.fail("nobody asks whether it is due"),
      record: (ids) => {
        begun.push(...ids);
        return Promise.resolve();
      },
    };
    await runDueTasks([task("a")], schedule, {
      ...{ capabilities: new Set<never>(), clock: new FakeClock(), log: new MemoryLogger() },
      ...{ signal: new AbortController().signal, evenIfNotDue: true },
    });
    assert.deepEqual([begun, ran], [["a"], ["a"]]);
  });

  it("begins nothing more once it is asked to stop", async () => {
    const stop = new AbortController();
    const first = task("a", () => {
      stop.abort();
    });
    await run([first, task("b")], () => Promise.resolve(true), stop);
    assert.deepEqual(ran, ["a"]);
  });
});

describe("startDueWork", () => {
  it("asks at once and then every minute, also after a round that failed", async () => {
    const clock = new FakeClock();
    let rounds = 0;
    const work = startDueWork(clock, () => {
      rounds += 1;
      return Promise.reject(new Error("invented"));
    });
    await settle();
    assert.equal(rounds, 1);
    clock.advance(ASK_EVERY_MS - 1);
    assert.equal(rounds, 1);
    clock.advance(1);
    await settle();
    assert.equal(rounds, 2);
    await work.stop();
    clock.advance(10 * ASK_EVERY_MS);
    assert.equal(rounds, 2, "nothing begins after the stop");
  });

  it("waits for the round that runs, which is told to stop", async () => {
    const clock = new FakeClock();
    let finish = (): void => undefined;
    let told = false;
    const work = startDueWork(clock, async (signal) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      told = signal.aborted;
    });
    let stopped = false;
    const stopping = work.stop().then(() => {
      stopped = true;
    });
    await settle();
    assert.equal(stopped, false);
    finish();
    await stopping;
    assert.equal(told, true);
    clock.advance(10 * ASK_EVERY_MS);
  });
});
