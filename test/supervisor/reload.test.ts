// End-to-end: a real supervisor object over real child processes. Each worker
// is test/supervisor/fixtures/worker.ts, which follows the drain protocol with
// the production gate. Every test proves afterwards that no process is left.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { GENERATION_ENV } from "../../src/supervisor/claimGate.js";
import type { OperatorNotice } from "../../src/supervisor/launch.js";
import { storeHealthProbe } from "../../src/supervisor/probe.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import { requestTrigger } from "../../src/supervisor/triggers.js";
import { MemoryLogger } from "../fakes/logger.js";
import { ChildHost, systemClock } from "./childHost.js";
import { MemoryGenerationStore, MemoryReloadRequestStore } from "./memoryStores.js";
import { startStoreServer } from "./storeServer.js";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE = join(import.meta.dirname, "fixtures", "worker.ts");
const PASS_THROUGH = [
  "PATH",
  "Path",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
];
const WAIT_MS = 60_000;

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASS_THROUGH) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

async function waitFor(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Builds a supervisor whose workers behave per version, as given in `modes`. */
async function harness(modes: Readonly<Record<string, string>>, probeTimeoutMs = WAIT_MS) {
  const generations = new MemoryGenerationStore(systemClock);
  const reloads = new MemoryReloadRequestStore(systemClock);
  const server = await startStoreServer(generations);
  const host = new ChildHost();
  const log = new MemoryLogger();
  const notices: OperatorNotice[] = [];
  const build = { version: "1" };
  const supervisor = new Supervisor(
    {
      processes: host,
      generations,
      clock: systemClock,
      log,
      probe: {
        // Only the build under test gets the short deadline; a healthy worker gets all the time it needs.
        async probe(target) {
          const version = (await generations.get(target.generationId))?.version ?? "";
          const timeoutMs = version in modes ? probeTimeoutMs : WAIT_MS;
          return storeHealthProbe({ generations, clock: systemClock, pollMs: 20, timeoutMs }).probe(
            target,
          );
        },
      },
      triggers: [requestTrigger(reloads, "main")],
      notifier: {
        notify: (notice) => {
          notices.push(notice);
          return Promise.resolve();
        },
      },
      launcher: (generation) => ({
        command: process.execPath,
        args: ["--import", "tsx", FIXTURE],
        cwd: ROOT,
        env: {
          ...baseEnv(),
          // The worker is compiled in memory, so a test leaves nothing in the temp directory.
          TSX_DISABLE_CACHE: "1",
          STORE_URL: server.url,
          [GENERATION_ENV]: generation.id,
          WORKER_MODE: modes[generation.version] ?? "healthy",
        },
      }),
      version: () => Promise.resolve(build.version),
    },
    {
      supervisor: "main",
      host: "test-host",
      pollMs: 20,
      restartBaseMs: 50,
      restartMaxMs: 200,
      stopTimeoutMs: WAIT_MS,
    },
  );
  const record = async (id: string) => {
    const found = await generations.get(id);
    assert.ok(found !== null, `generation ${id} exists`);
    return found;
  };
  /** Kills whatever is left, closes the server, and proves nothing survived. */
  const close = async (): Promise<void> => {
    await host.killAll();
    await server.close();
    assert.equal(host.running(), 0, "no child process may survive the test");
  };
  return { generations, reloads, server, host, log, notices, build, supervisor, record, close };
}

describe("hot reload with real worker processes", () => {
  it("an in-flight job survives a reload and the old worker leaves by itself", async () => {
    const h = await harness({});
    try {
      await h.supervisor.start();
      assert.equal((await h.record("1")).state, "live");
      await waitFor("generation 1 to start a job", () => h.server.count("1", "job-started") === 1);
      const oldPid = (await h.record("1")).pid;
      assert.ok(oldPid !== null);

      h.build.version = "2";
      const request = await h.reloads.request({ supervisor: "main", requestedBy: "alice" });
      await h.supervisor.step();

      assert.equal((await h.record("2")).state, "live");
      assert.equal((await h.record("1")).state, "draining");
      assert.equal((await h.reloads.get(request.id))?.outcome, "promoted");
      assert.equal((await h.reloads.get(request.id))?.generationId, "2");

      // The new generation takes over the claiming, and only once it is live.
      await waitFor("generation 2 to start a job", () => h.server.count("2", "job-started") >= 1);
      const firstClaim = h.server.events.find(
        (e) => e.generation === "2" && e.type === "job-started",
      );
      assert.equal(firstClaim?.state, "live");

      // The old worker is still there, still on its job, and stays as long as the job takes.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await h.supervisor.step();
      assert.equal(h.host.isAlive(oldPid), true, "the draining worker was not killed");
      assert.equal(h.server.count("1", "job-finished"), 0);
      assert.equal((await h.record("1")).state, "draining");

      h.server.release();
      await waitFor("generation 1 to exit", async () => {
        await h.supervisor.step();
        return (await h.record("1")).state === "exited";
      });
      const old = await h.record("1");
      assert.equal(old.exitCode, 0);
      assert.equal(h.server.count("1", "job-finished"), 1, "the in-flight job ran to completion");
      assert.equal(h.server.count("1", "job-started"), 1, "a draining worker claims nothing new");
      assert.equal(h.host.isAlive(oldPid), false);
      assert.equal((await h.record("2")).state, "live");
      assert.deepEqual(h.supervisor.snapshot(), { live: "2", draining: [] });

      await h.supervisor.stop();
      assert.equal((await h.record("2")).state, "exited");
      assert.equal((await h.record("2")).exitCode, 0);
      assert.equal(h.host.running(), 0);
      assert.equal(h.notices.length, 0);
    } finally {
      await h.close();
    }
  });

  const bad: readonly (readonly [string, RegExp, number, number | null])[] = [
    ["unhealthy", /^health check failed: config$/u, WAIT_MS, null],
    ["crash", /exit code 3/u, WAIT_MS, 3],
    ["silent", /^no health report within/u, 3000, null],
  ];
  for (const [mode, reason, probeTimeoutMs, exitCode] of bad) {
    it(`a bad new generation (${mode}) is rejected and the old one keeps its job`, async () => {
      const h = await harness({ "2": mode }, probeTimeoutMs);
      try {
        await h.supervisor.start();
        await waitFor(
          "generation 1 to start a job",
          () => h.server.count("1", "job-started") === 1,
        );
        const oldPid = (await h.record("1")).pid;
        assert.ok(oldPid !== null);

        h.build.version = "2";
        const request = await h.reloads.request({ supervisor: "main", requestedBy: "alice" });
        await h.supervisor.step();

        const rejected = await h.record("2");
        assert.equal(rejected.state, "rejected");
        assert.match(rejected.reason ?? "", reason);
        if (exitCode !== null) assert.equal(rejected.exitCode, exitCode);
        assert.equal(h.host.running(), 1, "the rejected worker is gone, the old one is not");
        assert.equal(h.host.isAlive(oldPid), true);
        assert.equal((await h.record("1")).state, "live");
        assert.deepEqual(h.supervisor.snapshot(), { live: "1", draining: [] });
        assert.equal(h.server.count("2", "job-started"), 0, "a rejected generation never claimed");
        assert.equal(h.server.count("1", "job-finished"), 0);

        const answered = await h.reloads.get(request.id);
        assert.equal(answered?.outcome, "rejected");
        assert.equal(answered?.generationId, "2");
        assert.equal(h.log.names().filter((n) => n === "supervisor.generation.rejected").length, 1);
        assert.equal(h.notices.length, 1);
        assert.equal(h.notices[0]?.liveGenerationId, "1");

        // The old generation carries on and finishes its job when the job is done.
        h.server.release();
        await waitFor(
          "generation 1 to finish its job",
          () => h.server.count("1", "job-finished") >= 1,
        );
        await h.supervisor.stop();
        assert.equal((await h.record("1")).state, "exited");
        assert.equal(h.host.running(), 0);
      } finally {
        await h.close();
      }
    });
  }
});
