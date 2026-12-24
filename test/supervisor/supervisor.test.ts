import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GENERATION_ENV } from "../../src/supervisor/claimGate.js";
import { launchWith } from "../../src/supervisor/launch.js";
import type { OperatorNotice, SupervisorOptions } from "../../src/supervisor/launch.js";
import type { ProbeResult, ProbeTarget } from "../../src/supervisor/probe.js";
import type { ReloadCompletion } from "../../src/supervisor/store.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import type { ReloadDemand, ReloadTrigger } from "../../src/supervisor/triggers.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { FakeProcessHost } from "./fakeProcessHost.js";
import { MemoryGenerationStore } from "./memoryStores.js";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A trigger the test fires by hand; it records how its demands were settled. */
class ManualTrigger implements ReloadTrigger {
  readonly settled: ReloadCompletion[] = [];
  closed = false;
  private pending = false;
  constructor(readonly id = "manual") {}
  fire(): void {
    this.pending = true;
  }
  poll(): Promise<ReloadDemand | null> {
    if (!this.pending) return Promise.resolve(null);
    this.pending = false;
    return Promise.resolve({ source: this.id });
  }
  settle(_demand: ReloadDemand, completion: ReloadCompletion): Promise<void> {
    this.settled.push(completion);
    return Promise.resolve();
  }
  close(): void {
    this.closed = true;
  }
}

function setup(overrides: Partial<SupervisorOptions> = {}) {
  const clock = new FakeClock();
  const generations = new MemoryGenerationStore(clock);
  const processes = new FakeProcessHost();
  const log = new MemoryLogger();
  const trigger = new ManualTrigger();
  const notices: OperatorNotice[] = [];
  const output: string[] = [];
  const state = {
    version: "1.0.0",
    /** Results the probe hands out, in order; a passed probe when empty. */
    probes: [] as (ProbeResult | ((target: ProbeTarget) => Promise<ProbeResult>))[],
    notifyFails: false,
  };
  const options: SupervisorOptions = {
    supervisor: "main",
    host: "host-a",
    pollMs: 100,
    restartBaseMs: 1000,
    restartMaxMs: 4000,
    ...overrides,
  };
  const supervisor = new Supervisor(
    {
      processes,
      generations,
      clock,
      log,
      triggers: [trigger],
      launcher: launchWith({ command: "node", args: ["worker.js"], cwd: ".", env: { KEEP: "1" } }),
      version: () => Promise.resolve(state.version),
      probe: {
        probe(target) {
          const next = state.probes.shift() ?? { ok: true };
          return typeof next === "function" ? next(target) : Promise.resolve(next);
        },
      },
      notifier: {
        notify(notice) {
          notices.push(notice);
          return state.notifyFails ? Promise.reject(new Error("webhook down")) : Promise.resolve();
        },
      },
      output: (line, stream, generation) => output.push(`${generation}:${stream}:${line}`),
    },
    options,
  );
  const stateOf = async (id: string) => (await generations.get(id))?.state;
  const count = (name: string) => log.names().filter((event) => event === name).length;
  return {
    clock,
    generations,
    processes,
    log,
    trigger,
    notices,
    output,
    state,
    supervisor,
    stateOf,
    count,
  };
}

describe("supervisor start", () => {
  it("records the generation before spawning, probes it, then makes it live", async () => {
    const t = setup();
    await t.supervisor.start();
    assert.equal(t.processes.spawned.length, 1);
    const spec = t.processes.last().spec;
    assert.equal(spec.env[GENERATION_ENV], "1");
    assert.equal(spec.env["KEEP"], "1");
    assert.equal(spec.limits, undefined, "a worker is never given a deadline");
    assert.equal(spec.signal, undefined);
    const stored = await t.generations.get("1");
    assert.equal(stored?.state, "live");
    assert.equal(stored?.pid, t.processes.last().pid);
    assert.equal(stored?.version, "1.0.0");
    assert.deepEqual(t.supervisor.snapshot(), { live: "1", draining: [] });
    assert.deepEqual(t.log.names(), [
      "supervisor.started",
      "supervisor.generation.starting",
      "supervisor.generation.live",
    ]);
  });

  it("rejects a generation that cannot be launched and retries with a growing delay", async () => {
    const t = setup();
    t.processes.failNextSpawn = true;
    await t.supervisor.start();
    assert.equal(await t.stateOf("1"), "rejected");
    assert.deepEqual(t.supervisor.snapshot(), { live: null, draining: [] });
    assert.equal(t.notices.length, 1);

    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 1, "no retry before the delay passed");

    t.state.probes.push({ ok: false, reason: "health check failed: config" });
    t.clock.advance(1000);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 2);
    assert.equal(await t.stateOf("2"), "rejected");

    t.clock.advance(1999);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 2, "the second delay is twice the first");
    t.clock.advance(1);
    await t.supervisor.step();
    assert.equal(await t.stateOf("3"), "live");
  });

  it("does not start a generation from an unreadable version", async () => {
    const t = setup();
    const supervisor = new Supervisor(
      {
        processes: t.processes,
        generations: t.generations,
        clock: t.clock,
        log: t.log,
        triggers: [t.trigger],
        launcher: launchWith({ command: "node", args: [], cwd: ".", env: {} }),
        version: () => Promise.reject(new Error("no version file")),
        probe: { probe: () => Promise.resolve({ ok: true }) },
        notifier: { notify: () => Promise.resolve() },
      },
      { supervisor: "main", host: "host-a", pollMs: 100, restartBaseMs: 1000, restartMaxMs: 4000 },
    );
    t.trigger.fire();
    await supervisor.start();
    assert.equal(t.processes.spawned.length, 0);
    assert.deepEqual(await t.generations.list(), []);
    assert.equal(t.trigger.settled[0]?.outcome, "rejected");
    assert.equal(t.count("supervisor.reload.failed"), 1);
  });
});

describe("supervisor reload", () => {
  it("promotes a healthy new generation and drains the old one without killing it", async () => {
    const t = setup();
    await t.supervisor.start();
    const old = t.processes.last();

    t.state.version = "2.0.0";
    t.trigger.fire();
    await t.supervisor.step();

    assert.equal(await t.stateOf("2"), "live");
    assert.equal(await t.stateOf("1"), "draining");
    assert.equal(old.killed, false, "the old worker is never killed by a reload");
    assert.equal(old.running, true);
    assert.deepEqual(t.supervisor.snapshot(), { live: "2", draining: ["1"] });
    assert.deepEqual(t.trigger.settled, [{ outcome: "promoted", generationId: "2", detail: null }]);

    // The old worker finishes by itself, whenever its jobs are done.
    old.exit(0);
    await flush();
    await t.supervisor.step();
    const finished = await t.generations.get("1");
    assert.equal(finished?.state, "exited");
    assert.equal(finished?.exitCode, 0);
    assert.deepEqual(t.supervisor.snapshot(), { live: "2", draining: [] });
    assert.equal(t.processes.spawned.length, 2);
  });

  it("does not let the old generation stop claiming before the new one is live", async () => {
    const t = setup();
    await t.supervisor.start();
    let oldStateDuringProbe: string | undefined;
    t.state.probes.push(async () => {
      oldStateDuringProbe = await t.stateOf("1");
      return { ok: true };
    });
    t.trigger.fire();
    await t.supervisor.step();
    assert.equal(oldStateDuringProbe, "live");
  });

  it("rejects an unhealthy new generation: stops it, keeps the old, one event and one notice", async () => {
    const t = setup();
    await t.supervisor.start();
    const old = t.processes.last();

    t.state.version = "2.0.0";
    t.state.probes.push({ ok: false, reason: "health check failed: migrations" });
    t.trigger.fire();
    await t.supervisor.step();

    const bad = t.processes.last();
    assert.equal(bad.killed, true);
    const rejected = await t.generations.get("2");
    assert.equal(rejected?.state, "rejected");
    assert.equal(rejected?.reason, "health check failed: migrations");
    assert.equal(await t.stateOf("1"), "live");
    assert.equal(old.killed, false);
    assert.deepEqual(t.supervisor.snapshot(), { live: "1", draining: [] });
    assert.equal(t.count("supervisor.generation.rejected"), 1);
    assert.deepEqual(t.notices, [
      {
        kind: "generation-rejected",
        supervisor: "main",
        generationId: "2",
        version: "2.0.0",
        reason: "health check failed: migrations",
        liveGenerationId: "1",
      },
    ]);
    assert.deepEqual(t.trigger.settled, [
      { outcome: "rejected", generationId: "2", detail: "health check failed: migrations" },
    ]);

    // A rejected build is not retried until someone asks again.
    await t.supervisor.step();
    t.clock.advance(60_000);
    await t.supervisor.step();
    assert.equal(t.processes.spawned.length, 2);
    assert.equal(t.notices.length, 1);
  });

  it("treats a probe that throws as a failure, never a pass", async () => {
    const t = setup();
    await t.supervisor.start();
    t.state.probes.push(() => Promise.reject(new Error("probe bug")));
    t.trigger.fire();
    await t.supervisor.step();
    assert.equal(await t.stateOf("2"), "rejected");
    assert.equal(await t.stateOf("1"), "live");
  });

  it("rejects a candidate that exits while it is probed, with its exit code", async () => {
    const t = setup();
    await t.supervisor.start();
    t.state.probes.push(async () => {
      t.processes.last().exit(3);
      await flush();
      return { ok: false, reason: "the worker exited during the health probe (exit code 3)" };
    });
    t.trigger.fire();
    await t.supervisor.step();
    const rejected = await t.generations.get("2");
    assert.equal(rejected?.state, "rejected");
    assert.equal(rejected?.exitCode, 3);
  });

  it("keeps the notice failure from changing the outcome", async () => {
    const t = setup();
    await t.supervisor.start();
    t.state.notifyFails = true;
    t.state.probes.push({ ok: false, reason: "health check failed: config" });
    t.trigger.fire();
    await t.supervisor.step();
    assert.equal(await t.stateOf("2"), "rejected");
    assert.equal(await t.stateOf("1"), "live");
    assert.equal(t.count("supervisor.notice.failed"), 1);
  });

  it("posts no operator notice when the probe was cut short by shutdown", async () => {
    const t = setup();
    await t.supervisor.start();
    const stopping = new AbortController();
    t.state.probes.push(() => {
      stopping.abort();
      return Promise.resolve({ ok: false, reason: "the supervisor is stopping" });
    });
    t.trigger.fire();
    await t.supervisor.step(stopping.signal);
    assert.equal(await t.stateOf("2"), "rejected");
    assert.equal(t.processes.last().killed, true);
    assert.equal(t.notices.length, 0);
  });

  it("kills the candidate when the store fails mid roll-out, so nothing is orphaned", async () => {
    const t = setup();
    await t.supervisor.start();
    const original = t.generations.transition.bind(t.generations);
    let failed = false;
    t.generations.transition = (id, from, to, patch) => {
      if (id === "2" && !failed) {
        failed = true;
        return Promise.reject(new Error("connection lost"));
      }
      return original(id, from, to, patch);
    };
    t.trigger.fire();
    await assert.rejects(() => t.supervisor.step());
    assert.equal(t.processes.last().killed, true);
    assert.equal(t.processes.last().running, false);
    assert.deepEqual(t.supervisor.snapshot(), { live: "1", draining: [] });
    assert.equal(await t.stateOf("1"), "live");
  });

  it("passes worker output through with the generation it came from", async () => {
    const t = setup();
    await t.supervisor.start();
    t.processes.last().print('{"event":"job.done"}');
    t.processes.last().print("warning", "stderr");
    assert.deepEqual(t.output, ['1:stdout:{"event":"job.done"}', "1:stderr:warning"]);
  });
});

describe("supervisor crash handling", () => {
  it("records a live generation that died and starts another after the delay", async () => {
    const t = setup();
    await t.supervisor.start();
    t.processes.last().exit(1);
    await flush();
    await t.supervisor.step();
    const crashed = await t.generations.get("1");
    assert.equal(crashed?.state, "exited");
    assert.equal(crashed?.exitCode, 1);
    assert.equal(t.count("supervisor.generation.crashed"), 1);
    assert.equal(t.processes.spawned.length, 1);

    t.clock.advance(1000);
    await t.supervisor.step();
    assert.equal(await t.stateOf("2"), "live");
  });
});

describe("supervisor restart (adoption)", () => {
  it("keeps a still-running live worker working until the new generation is healthy", async () => {
    const t = setup();
    const left = await t.generations.create({ supervisor: "main", host: "host-a", version: "0.9" });
    await t.generations.transition(left.id, "starting", "probing", { pid: 77 });
    await t.generations.transition(left.id, "probing", "live");
    t.processes.foreign.add(77);

    let adoptedStateDuringProbe: string | undefined;
    t.state.probes.push(async () => {
      adoptedStateDuringProbe = await t.stateOf(left.id);
      return { ok: true };
    });
    await t.supervisor.start();
    assert.equal(adoptedStateDuringProbe, "live");
    assert.equal(await t.stateOf(left.id), "draining");
    assert.deepEqual(t.supervisor.snapshot(), { live: "2", draining: [left.id] });
    assert.deepEqual(t.processes.killedTrees, [], "an adopted worker is never killed by pid");

    t.processes.foreign.delete(77);
    await t.supervisor.step();
    assert.equal(await t.stateOf(left.id), "exited");
  });

  it("keeps the adopted worker live when the fresh generation is rejected", async () => {
    const t = setup();
    const left = await t.generations.create({ supervisor: "main", host: "host-a", version: "0.9" });
    await t.generations.transition(left.id, "starting", "probing", { pid: 77 });
    await t.generations.transition(left.id, "probing", "live");
    t.processes.foreign.add(77);
    t.state.probes.push({ ok: false, reason: "health check failed: config" });
    await t.supervisor.start();
    assert.equal(await t.stateOf(left.id), "live");
    assert.deepEqual(t.supervisor.snapshot(), { live: left.id, draining: [] });
  });

  it("closes the books on generations that are gone or never became live", async () => {
    const t = setup();
    const dead = await t.generations.create({ supervisor: "main", host: "host-a", version: "0.7" });
    await t.generations.transition(dead.id, "starting", "probing", { pid: 55 });
    await t.generations.transition(dead.id, "probing", "live");
    const half = await t.generations.create({ supervisor: "main", host: "host-a", version: "0.8" });
    await t.generations.transition(half.id, "starting", "probing", { pid: 56 });
    t.processes.foreign.add(56);
    const never = await t.generations.create({
      supervisor: "main",
      host: "host-a",
      version: "0.8",
    });
    const elsewhere = await t.generations.create({
      supervisor: "main",
      host: "host-b",
      version: "1",
    });

    await t.supervisor.start();
    assert.equal(await t.stateOf(dead.id), "exited");
    assert.equal(await t.stateOf(half.id), "rejected");
    assert.equal(await t.stateOf(never.id), "rejected");
    assert.equal(await t.stateOf(elsewhere.id), "starting", "another host's row is left alone");
    assert.deepEqual(t.processes.killedTrees, []);
    assert.equal(t.supervisor.snapshot().live, "5");
  });
});

describe("supervisor stop", () => {
  it("drains every generation and waits for the workers to finish by themselves", async () => {
    const t = setup();
    await t.supervisor.start();
    t.trigger.fire();
    await t.supervisor.step();
    const [first, second] = t.processes.spawned;
    assert.ok(first !== undefined && second !== undefined);

    let stopped = false;
    const stopping = t.supervisor.stop().then(() => {
      stopped = true;
    });
    await flush();
    assert.equal(await t.stateOf("2"), "draining");
    assert.equal(stopped, false, "stop waits while workers still hold jobs");
    first.exit(0);
    await flush();
    assert.equal(stopped, false);
    second.exit(0);
    await stopping;

    assert.equal(first.killed, false);
    assert.equal(second.killed, false);
    assert.equal(await t.stateOf("1"), "exited");
    assert.equal(await t.stateOf("2"), "exited");
    assert.equal(t.trigger.closed, true);
    assert.equal(t.clock.pendingTimers, 0, "no timer is left behind");
  });

  it("kills its own workers only after a configured stop timeout", async () => {
    const t = setup({ stopTimeoutMs: 1000 });
    await t.supervisor.start();
    const worker = t.processes.last();
    let stopped = false;
    const stopping = t.supervisor.stop().then(() => {
      stopped = true;
    });
    for (let waited = 0; waited < 900; waited += 100) {
      await flush();
      t.clock.advance(100);
    }
    await flush();
    assert.equal(worker.killed, false, "not before the timeout");
    assert.equal(stopped, false);
    for (let i = 0; i < 5 && !stopped; i += 1) {
      t.clock.advance(100);
      await flush();
    }
    await stopping;
    assert.equal(worker.killed, true);
    const record = await t.generations.get("1");
    assert.equal(record?.state, "exited");
    assert.match(record?.reason ?? "", /stop timeout/u);
    assert.equal(t.count("supervisor.generation.killed"), 1);
  });
});

describe("supervisor run loop", () => {
  it("starts, reloads on demand, survives a failed poll, and drains on abort", async () => {
    const t = setup();
    const abort = new AbortController();
    const running = t.supervisor.run(abort.signal);
    await flush();
    assert.equal(await t.stateOf("1"), "live");

    t.trigger.fire();
    t.clock.advance(100);
    await flush();
    await flush();
    assert.equal(await t.stateOf("2"), "live");
    assert.equal(await t.stateOf("1"), "draining");

    // The old worker exiting wakes the loop without waiting for the next poll.
    t.processes.spawned[0]?.exit(0);
    await flush();
    await flush();
    assert.equal(await t.stateOf("1"), "exited");

    abort.abort();
    await flush();
    assert.equal(await t.stateOf("2"), "draining");
    t.processes.last().exit(0);
    await running;
    assert.equal(await t.stateOf("2"), "exited");
    assert.equal(t.log.names().at(-1), "supervisor.stopped");
    assert.equal(t.clock.pendingTimers, 0);
  });

  it("logs a failed poll and keeps running", async () => {
    const t = setup();
    const abort = new AbortController();
    const running = t.supervisor.run(abort.signal);
    await flush();
    t.trigger.poll = () => Promise.resolve({ source: "manual" });
    const create = t.generations.create.bind(t.generations);
    let failures = 1;
    t.generations.create = (input) =>
      failures-- > 0 ? Promise.reject(new Error("connection lost")) : create(input);
    t.clock.advance(100);
    await flush();
    await flush();
    assert.equal(t.count("supervisor.step.failed"), 1);
    t.trigger.poll = () => Promise.resolve(null);
    assert.deepEqual(t.supervisor.snapshot(), { live: "1", draining: [] });

    abort.abort();
    await flush();
    t.processes.last().exit(0);
    await running;
  });
});
