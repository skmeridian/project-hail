import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  RUN_MARKER_ENV,
  pidOfLocator,
  processGeneration,
  processLocator,
  startOfGeneration,
  withTrackedProcess,
} from "../../../src/runners/process/tracked.js";
import type { SpawnSpec } from "../../../src/runners/types.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { FakeProcessHost } from "../../fakes/processHost.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";

const spec: SpawnSpec = { command: "widget-agent", args: [], cwd: "workspace", env: {} };
const owner = { kind: "run", id: "run-1" } as const;

function setup() {
  const host = new FakeProcessHost();
  const ledger = new MemoryResourceTracker();
  const log = new MemoryLogger();
  return {
    host,
    ledger,
    log,
    deps: { host, ledger, hostName: "worker-a", log, now: () => 1_700_000 },
  };
}

describe("withTrackedProcess", () => {
  it("registers before the spawn, records the pid, and releases after the tree is gone", async () => {
    const { host, ledger, deps } = setup();
    host.onSpawn = (spawned) => {
      assert.deepEqual(ledger.journal, ["intent:res-1"], "the row exists before the process");
      assert.equal(spawned.spec.env[RUN_MARKER_ENV], ledger.rows.get("res-1")?.marker);
      assert.match(spawned.spec.env[RUN_MARKER_ENV] ?? "", /^[0-9a-f-]{36}$/u);
      const pending = ledger.rows.get("res-1");
      assert.equal(pending?.kind, "process");
      assert.equal(pending.host, "worker-a");
      assert.deepEqual(pending.owner, owner);
      assert.equal(pidOfLocator(pending.locator), null);
    };
    const result = await withTrackedProcess(deps, spec, { owner }, (child) => {
      assert.equal(ledger.rows.get("res-1")?.locator, "5000");
      assert.equal(ledger.rows.get("res-1")?.generation, "1700000");
      assert.equal(host.isAlive(5000), true);
      return Promise.resolve(`pid ${String(child.pid)}`);
    });
    assert.equal(result, "pid 5000");
    assert.deepEqual(ledger.journal, ["intent:res-1", "attach:res-1=5000", "release:res-1"]);
    assert.deepEqual(host.livePids(), [], "the process was killed even though the caller did not");
    assert.deepEqual(ledger.active(), []);
  });

  it("kills the tree and releases the row when the caller throws", async () => {
    const { host, ledger, deps } = setup();
    await assert.rejects(
      withTrackedProcess(deps, spec, { owner }, () => Promise.reject(new Error("handler failed"))),
      /handler failed/u,
    );
    assert.equal(host.spawned[0]?.killCalls, 1);
    assert.deepEqual(host.livePids(), []);
    assert.deepEqual(ledger.active(), []);
  });

  it("keeps the row of a process that could not be killed, for the janitor", async () => {
    const { host, ledger, log, deps } = setup();
    host.onSpawn = (spawned) => spawned.end({ exitCode: null, killFailed: true });
    assert.equal(await withTrackedProcess(deps, spec, { owner }, () => Promise.resolve(1)), 1);
    assert.deepEqual(
      ledger.active().map((row) => row.locator),
      ["5000"],
    );
    assert.ok(log.events.some(({ name }) => name === "process.kill-failed"));
  });

  it("tells the owner of the directories when a process may still be there", async () => {
    const { host, deps } = setup();
    let told = 0;
    const onLeft = (): void => {
      told += 1;
    };
    await withTrackedProcess({ ...deps, onLeft }, spec, { owner }, () => Promise.resolve(1));
    assert.equal(told, 0, "that one is gone");
    host.onSpawn = (spawned) => spawned.end({ exitCode: null, killFailed: true });
    const fails = () => Promise.reject(new Error("the job was stopped"));
    await assert.rejects(withTrackedProcess({ ...deps, onLeft }, spec, { owner }, fails));
    assert.equal(told, 1);
  });

  it("starts nothing when the ledger cannot record the process", async () => {
    const { host, ledger, deps } = setup();
    ledger.failNextRegister = new Error("database unavailable");
    await assert.rejects(
      withTrackedProcess(deps, spec, { owner }, () => Promise.resolve(1)),
      /database unavailable/u,
    );
    assert.equal(host.spawned.length, 0);
  });

  it("kills the child when recording its pid fails", async () => {
    const { host, ledger, deps } = setup();
    ledger.attach = () => Promise.reject(new Error("connection lost"));
    await assert.rejects(
      withTrackedProcess(deps, spec, { owner }, () => Promise.resolve(1)),
      /connection lost/u,
    );
    assert.deepEqual(host.livePids(), []);
    assert.deepEqual(ledger.active(), []);
  });

  it("releases the row of a process that never launched", async () => {
    const { host, ledger, deps } = setup();
    host.failNextLaunch = "not found";
    const exit = await withTrackedProcess(deps, spec, { owner }, (child) => child.exited);
    assert.equal(exit.launchError, "not found");
    assert.deepEqual(ledger.journal, ["intent:res-1", "release:res-1"]);
  });

  it("keeps the caller's result when the release fails, and says so in the log", async () => {
    const { ledger, log, deps } = setup();
    ledger.release = () => Promise.reject(new Error("connection lost"));
    assert.equal(await withTrackedProcess(deps, spec, { owner }, () => Promise.resolve(7)), 7);
    assert.deepEqual(log.names(), ["process.release-failed"]);
    assert.equal(ledger.active().length, 1, "the row stays for the janitor");
  });

  it("records the generation the operating system reports, or no pid at all without one", async () => {
    const known = setup();
    const inspect = (pid: number) => Promise.resolve({ pid, generation: "ticks:77" });
    await withTrackedProcess({ ...known.deps, inspect }, spec, { owner }, () => {
      const row = known.ledger.rows.get("res-1");
      assert.equal(row?.generation, "ticks:77");
      const starter = { pid: process.pid, generation: "ticks:77" };
      assert.deepEqual(known.ledger.intents[0]?.meta, { starter });
      return Promise.resolve(null);
    });

    const unknown = setup();
    for (const failing of [() => Promise.resolve(null), () => Promise.reject(new Error("no ps"))]) {
      await withTrackedProcess({ ...unknown.deps, inspect: failing }, spec, { owner }, () =>
        Promise.resolve(null),
      );
    }
    assert.deepEqual(
      unknown.ledger.journal,
      ["intent:res-1", "release:res-1", "intent:res-2", "release:res-2"],
      "an unverifiable pid is not attached; the marker stays the way to find the child",
    );
    assert.deepEqual(unknown.host.livePids(), []);
  });

  it("passes an expiry through to the ledger", async () => {
    const { ledger, deps } = setup();
    const expiresAt = new Date("2026-01-02T00:00:00.000Z");
    await withTrackedProcess(deps, spec, { owner, expiresAt }, () => Promise.resolve(null));
    assert.deepEqual(ledger.rows.get("res-1")?.expiresAt, expiresAt);
  });
});

describe("process locators", () => {
  it("round-trips a pid and rejects everything else", () => {
    assert.equal(pidOfLocator(processLocator(4242)), 4242);
    for (const bad of ["", "0", "1", "-5", "42x", "4 2", "99999999999"]) {
      assert.equal(pidOfLocator(bad), null, bad);
    }
    assert.equal(startOfGeneration(processGeneration(1_700_000.9)), 1_700_000);
    assert.equal(startOfGeneration(undefined), null);
    assert.equal(startOfGeneration("marker-text"), null);
  });
});
