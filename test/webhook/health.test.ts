import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHealthMonitor, healthResponse, readyResponse } from "../../src/webhook/health.js";
import type { HealthProbe } from "../../src/webhook/health.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { bodyOf, flush } from "./support.js";

interface Probe {
  readonly probe: HealthProbe;
  readonly signals: AbortSignal[];
  /** Settles the oldest unsettled probe. */
  settle(ok: boolean): void;
}

function manualProbe(): Probe {
  const waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const signals: AbortSignal[] = [];
  return {
    signals,
    probe: (signal) => {
      signals.push(signal);
      return new Promise<void>((resolve, reject) => {
        waiting.push({ resolve, reject });
      });
    },
    settle(ok) {
      const next = waiting.shift();
      assert.ok(next, "no probe is in flight");
      if (ok) next.resolve();
      else next.reject(new Error("unreachable"));
    },
  };
}

function monitorWith(probe: HealthProbe) {
  const clock = new FakeClock();
  const log = new MemoryLogger();
  const monitor = createHealthMonitor({ probe, clock, log, intervalMs: 5000, timeoutMs: 1000 });
  return { clock, log, monitor };
}

describe("createHealthMonitor", () => {
  it("is unknown until the first probe settles, then remembers the result", async () => {
    const probe = manualProbe();
    const { monitor, clock } = monitorWith(probe.probe);
    assert.deepEqual(monitor.snapshot(), { database: "unknown", checkedAt: null });
    monitor.start();
    await flush();
    assert.equal(probe.signals.length, 1);
    assert.equal(monitor.snapshot().database, "unknown");
    probe.settle(true);
    await flush();
    assert.deepEqual(monitor.snapshot(), { database: "up", checkedAt: clock.now() });
    monitor.stop();
  });

  it("probes again only after the interval, one probe at a time", async () => {
    const probe = manualProbe();
    const { monitor, clock } = monitorWith(probe.probe);
    monitor.start();
    monitor.start();
    await flush();
    assert.equal(probe.signals.length, 1, "a second start does not start a second loop");
    probe.settle(true);
    await flush();
    clock.advance(4999);
    await flush();
    assert.equal(probe.signals.length, 1);
    clock.advance(1);
    await flush();
    assert.equal(probe.signals.length, 2);
    probe.settle(false);
    await flush();
    assert.equal(monitor.snapshot().database, "down");
    monitor.stop();
  });

  it("counts a probe that does not answer in time as down and aborts it", async () => {
    const probe = manualProbe();
    const { monitor, clock } = monitorWith(probe.probe);
    monitor.start();
    await flush();
    clock.advance(1000);
    assert.equal(monitor.snapshot().database, "down");
    assert.equal(probe.signals[0]?.aborted, true);
    probe.settle(true);
    await flush();
    assert.equal(
      monitor.snapshot().database,
      "down",
      "a late answer does not overwrite the timeout",
    );
    monitor.stop();
  });

  it("treats a probe that throws synchronously as down", async () => {
    const { monitor } = monitorWith(() => {
      throw new Error("no pool");
    });
    monitor.start();
    await flush();
    assert.equal(monitor.snapshot().database, "down");
    monitor.stop();
  });

  it("logs a state change once, not every probe", async () => {
    const probe = manualProbe();
    const { monitor, clock, log } = monitorWith(probe.probe);
    monitor.start();
    for (const ok of [true, true, false, false, true]) {
      await flush();
      probe.settle(ok);
      await flush();
      clock.advance(5000);
    }
    assert.deepEqual(log.names(), [
      "health.database.up",
      "health.database.down",
      "health.database.up",
    ]);
    monitor.stop();
  });

  it("leaves no timer and no running probe behind after stop", async () => {
    const probe = manualProbe();
    const { monitor, clock } = monitorWith(probe.probe);
    monitor.start();
    await flush();
    probe.settle(true);
    await flush();
    clock.advance(5000);
    await flush();
    monitor.stop();
    assert.equal(clock.pendingTimers, 0);
    assert.equal(probe.signals[1]?.aborted, true);
    probe.settle(false);
    await flush();
    assert.equal(monitor.snapshot().database, "up", "a probe from before stop is ignored");
    assert.equal(clock.pendingTimers, 0);
  });
});

describe("health and readiness answers", () => {
  const at = new Date("2026-01-01T00:00:00.000Z");

  it("reports liveness as 200 whatever the database state", () => {
    for (const database of ["unknown", "up", "down"] as const) {
      const response = healthResponse({ database, checkedAt: at });
      assert.equal(response.status, 200);
      assert.deepEqual(bodyOf(response), {
        status: "ok",
        database,
        checkedAt: "2026-01-01T00:00:00.000Z",
      });
    }
    assert.equal(
      bodyOf(healthResponse({ database: "unknown", checkedAt: null }))["checkedAt"],
      null,
    );
  });

  it("is ready only when the database is up and the server is not draining", () => {
    assert.equal(readyResponse({ database: "up", checkedAt: at }, false).status, 200);
    const cases = [
      { database: "up", draining: true, reason: "draining" },
      { database: "down", draining: false, reason: "database_down" },
      { database: "unknown", draining: false, reason: "starting" },
    ] as const;
    for (const { database, draining, reason } of cases) {
      const response = readyResponse({ database, checkedAt: at }, draining);
      assert.equal(response.status, 503);
      assert.deepEqual(bodyOf(response), { status: "unavailable", reason });
    }
  });
});
