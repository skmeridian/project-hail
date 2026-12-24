import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ProcessExit } from "../../src/runners/types.js";
import { storeHealthProbe } from "../../src/supervisor/probe.js";
import type { ProbeResult } from "../../src/supervisor/probe.js";
import { restartDelay } from "../../src/supervisor/wait.js";
import { FakeClock } from "../fakes/clock.js";
import { exitOf } from "./fakeProcessHost.js";
import { MemoryGenerationStore } from "./memoryStores.js";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const HEALTHY = { ok: true, checks: [{ name: "config", ok: true }] };

async function setup() {
  const clock = new FakeClock();
  const generations = new MemoryGenerationStore(clock);
  const made = await generations.create({ supervisor: "main", host: "h", version: "1" });
  await generations.transition(made.id, "starting", "probing", { pid: 1 });
  let end: (exit: ProcessExit) => void = () => undefined;
  const exited = new Promise<ProcessExit>((resolve) => {
    end = resolve;
  });
  const probe = storeHealthProbe({ generations, clock, pollMs: 100, timeoutMs: 1000 });
  return { clock, generations, id: made.id, exited, end, probe };
}

/** Advances the fake clock in poll-sized steps until the probe settles. */
async function settle(clock: FakeClock, pending: Promise<ProbeResult>, steps = 30) {
  let result: ProbeResult | undefined;
  void pending.then((value) => {
    result = value;
  });
  for (let i = 0; i < steps && result === undefined; i += 1) {
    await flush();
    clock.advance(100);
  }
  await flush();
  return result;
}

describe("store health probe", () => {
  it("passes once the worker reported every check healthy", async () => {
    const t = await setup();
    const pending = t.probe.probe({ generationId: t.id, exited: t.exited });
    await flush();
    t.clock.advance(100);
    await t.generations.reportHealth(t.id, HEALTHY);
    assert.deepEqual(await settle(t.clock, pending), { ok: true });
    assert.equal(t.clock.pendingTimers, 0);
  });

  it("fails on a report with a failed check and names the check, not its detail", async () => {
    const t = await setup();
    await t.generations.reportHealth(t.id, {
      ok: false,
      checks: [
        { name: "migrations", ok: false, detail: "internal detail that stays out of the reason" },
        { name: "config", ok: true },
      ],
    });
    const result = await t.probe.probe({ generationId: t.id, exited: t.exited });
    assert.deepEqual(result, { ok: false, reason: "health check failed: migrations" });
  });

  it("does not pass a report that says ok but lists no checks", async () => {
    const t = await setup();
    await t.generations.reportHealth(t.id, { ok: true, checks: [] });
    const result = await t.probe.probe({ generationId: t.id, exited: t.exited });
    assert.equal(result.ok, false);
  });

  it("fails when no report arrives in time: silence is not health", async () => {
    const t = await setup();
    const result = await settle(t.clock, t.probe.probe({ generationId: t.id, exited: t.exited }));
    assert.deepEqual(result, { ok: false, reason: "no health report within 1s" });
    assert.equal(t.clock.pendingTimers, 0);
  });

  it("fails at once when the worker exits, even with exit code 0", async () => {
    const t = await setup();
    const pending = t.probe.probe({ generationId: t.id, exited: t.exited });
    await flush();
    t.end(exitOf(0));
    const result = await pending;
    assert.deepEqual(result, {
      ok: false,
      reason: "the worker exited during the health probe (exit code 0)",
    });
    assert.equal(
      t.clock.now().getTime(),
      new FakeClock().now().getTime(),
      "no waiting for a timer",
    );
    assert.equal(t.clock.pendingTimers, 0);
  });

  it("fails when the generation record is missing", async () => {
    const t = await setup();
    const result = await t.probe.probe({ generationId: "404", exited: t.exited });
    assert.deepEqual(result, { ok: false, reason: "the generation record is missing" });
  });

  it("stops when the supervisor is stopping", async () => {
    const t = await setup();
    const abort = new AbortController();
    const pending = t.probe.probe({ generationId: t.id, exited: t.exited, signal: abort.signal });
    await flush();
    abort.abort();
    assert.deepEqual(await pending, { ok: false, reason: "the supervisor is stopping" });
    assert.equal(t.clock.pendingTimers, 0);
  });

  it("keeps trying while the store is unreadable, then fails at the deadline", async () => {
    const t = await setup();
    const probe = storeHealthProbe({
      generations: { get: () => Promise.reject(new Error("connection lost")) },
      clock: t.clock,
      pollMs: 100,
      timeoutMs: 1000,
    });
    const result = await settle(t.clock, probe.probe({ generationId: t.id, exited: t.exited }));
    assert.equal(result?.ok, false);
  });
});

describe("restartDelay", () => {
  it("is zero for the first attempt, then doubles up to the cap", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 500].map((failures) => restartDelay(failures, 1000, 5000)),
      [0, 1000, 2000, 4000, 5000, 5000, 5000],
    );
  });
});
