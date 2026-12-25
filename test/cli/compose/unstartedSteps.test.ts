// Who could take a step, and when a wait is worth a message: decided from stored signs of life.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { overdue } from "../../../src/cli/compose/unstartedSteps.js";
import type { JobNeed, WorkerMode } from "../../../src/core/types.js";
import { workersFor } from "../../../src/core/unstartedSteps.js";
import type { WorkerPresence } from "../../../src/core/workerPresence.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date("2026-03-02T12:00:00.000Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const LIMITS = { noWorkerMs: 30 * MINUTE, busyMs: 2 * HOUR };

/** A process that started, and was last seen, that long ago. */
const process = (
  mode: WorkerMode,
  started: number,
  seen: number,
  more: { needs?: readonly JobNeed[]; host?: string; crashed?: boolean } = {},
): WorkerPresence => ({
  ...{ workerId: `w-${mode}-${String(started)}`, instanceId: "hail-a", version: "1.2.3", mode },
  host: more.host ?? "host-a",
  capabilities: new Set(more.needs ?? ["agent", "workspace"]),
  ...{ startedAt: ago(started), lastSeenAt: ago(seen) },
  endedAt: seen === 0 || more.crashed === true ? null : ago(seen),
  alive: seen === 0,
});
const told = (waited: number, processes: readonly WorkerPresence[]): boolean =>
  overdue(ago(waited), workersFor("run.fixer", processes), LIMITS, NOW);
/** The shortest wait, in whole minutes, that is announced. */
const limit = (processes: readonly WorkerPresence[]): number => {
  let minutes = 0;
  while (!told(minutes * MINUTE, processes)) minutes += 1;
  return minutes;
};

describe("a step nobody has started", () => {
  it("is announced after 30 minutes when no worker that can take it was ever there", () => {
    assert.equal(limit([]), 30);
    assert.equal(limit([process("loop", 5 * HOUR, 0, { needs: [] })]), 30);
  });

  it("is announced after two hours when such workers are running", () => {
    assert.equal(limit([process("loop", 5 * HOUR, 0)]), 120);
    // One that crashed or a nightly run beside it changes nothing.
    const others = [process("loop", HOUR, HOUR), process("once", HOUR, HOUR)];
    assert.equal(limit([process("loop", 5 * HOUR, 0), ...others]), 120);
  });

  it("says nothing about a restart, however long the step had waited for a busy worker", () => {
    const restarting = [process("loop", 9 * HOUR, 2 * MINUTE)];
    assert.equal(told(100 * MINUTE, restarting), false);
    assert.equal(told(100 * MINUTE, [process("loop", 9 * HOUR, 31 * MINUTE)]), true);
    assert.equal(told(9 * HOUR, [process("loop", MINUTE, 0)]), false, "it has only just come back");
  });
});

describe("where workers run on a schedule", () => {
  it("waits two hours when they come every five minutes or every hour", () => {
    for (const every of [5 * MINUTE, HOUR]) {
      const runs = [process("once", every + MINUTE, every), process("once", MINUTE, 30_000)];
      assert.equal(limit(runs), 120, `every ${String(every / MINUTE)} minutes`);
    }
  });

  it("waits two nights when they come nightly, also while tonight's run is at work", () => {
    const nightly = [process("drain", 34 * HOUR, 33 * HOUR), process("drain", 10 * HOUR, 9 * HOUR)];
    assert.equal(limit(nightly), 48 * 60);
    const tonight = [process("drain", 24 * HOUR, 23 * HOUR), process("drain", MINUTE, 0)];
    assert.equal(told(20 * HOUR, tonight), false, "it was waiting for tonight");
    // The two runs started a minute less than a day apart, and the limit is twice that.
    assert.equal(limit(tonight), 2 * (24 * 60 - 1));
  });

  it("waits 26 hours when only one run is known", () => {
    assert.equal(limit([process("once", 3 * HOUR, 3 * HOUR)]), 26 * 60);
    assert.equal(limit([process("once", 3 * HOUR, 3 * HOUR, { crashed: true })]), 26 * 60);
  });

  it("still announces a schedule that stopped", () => {
    const stopped = [process("once", 73 * HOUR, 73 * HOUR), process("once", 72 * HOUR, 72 * HOUR)];
    assert.equal(limit(stopped), 120);
  });

  it("reads the time between two runs of one host, not of two hosts with the same schedule", () => {
    const night = (hours: number, host: string) => process("once", hours, hours, { host });
    const runs = [
      ...[night(34 * HOUR, "host-a"), night(33.9 * HOUR, "host-b")],
      ...[night(10 * HOUR, "host-a"), night(9.9 * HOUR, "host-b")],
    ];
    assert.equal(limit(runs), 48 * 60);
    // Where every run has a host name of its own, the run before it counts.
    assert.equal(limit([night(5 * HOUR, "pod-1"), night(2 * HOUR, "pod-2")]), 6 * 60);
  });

  it("does not take a run by hand for a schedule once a loop was there after it", () => {
    const byHand = process("once", 50 * HOUR, 50 * HOUR);
    assert.equal(limit([byHand, process("loop", 40 * HOUR, HOUR)]), 30);
  });
});
