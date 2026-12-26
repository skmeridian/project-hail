import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { createAgentExecutor } from "../../../src/runners/process/executor.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import { nodeScratchFs } from "../../../src/runners/process/scratchFs.js";
import { createTreeKiller } from "../../../src/runners/process/tree.js";
import type { HostRunRequest } from "../../../src/runners/process/executorTypes.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { lineRunner } from "./lineRunner.js";
import { CHILD_SCRIPT, assertAllGone, noteStarted, tempDir } from "./support.js";

const work = tempDir("hail-executor-");
const host = createNodeProcessHost({
  killer: createTreeKiller({ termGraceMs: 300 }),
  sweepCwdUnder: [work.dir],
});
const ledger = new MemoryResourceTracker();
const log = new MemoryLogger();
const pids: number[] = [];
const preservedWhileAlive: boolean[] = [];

const runs = { touch: () => Promise.resolve(true), finish: () => Promise.resolve() };
const executor = createAgentExecutor({
  host,
  ledger,
  runs,
  limits: { postFinalMs: 1_500 },
  scrub: (text) => text,
  transcriptMaxBytes: 1024 ** 2,
  freeSpace: () => Promise.resolve({ disk: null, memory: null }),
  hostName: "worker-a",
  clock: {
    now: () => new Date(),
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return { cancel: () => clearTimeout(timer) };
    },
  },
  log,
  hostEnv: {
    ...process.env,
    GH_TOKEN: "host-credential",
    HAIL_WEBHOOK_SECRET: "host-secret",
    WIDGET_API_KEY: "widget-key-value",
    DEPLOY_PASSWORD: "host-secret",
  },
  fs: nodeScratchFs,
  hostScratchRoot: path.join(work.dir, "host-only"),
  gitVersion: "git version 2.45.1\n",
  agentGitIdentity: { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") },
  preserveWork: () => {
    const attached = ledger.journal.filter((entry) => entry.startsWith("attach:")).at(-1);
    const pid = Number(attached?.split("=")[1]);
    assert.ok(Number.isInteger(pid) && pid > 1, "the run's pid was recorded");
    pids.push(noteStarted(pid));
    preservedWhileAlive.push(host.isAlive(pid));
    return Promise.resolve(undefined);
  },
});

function request(id: string, overrides: Partial<HostRunRequest> = {}): HostRunRequest {
  const cwd = path.join(work.dir, id, "workspace");
  mkdirSync(cwd, { recursive: true });
  return {
    runId: id,
    threadKey: "octo-org/widgets#7",
    role: "fix",
    profile: "workspace-write",
    cwd,
    prompt: "Fix the quoted finding.",
    auth: { mode: "subscription", apiKeyEnv: ["WIDGET_API_KEY"] },
    timeoutMs: 60_000,
    scratchDir: path.join(work.dir, id, "scratch"),
    transcriptPath: path.join(work.dir, id, "transcript.log"),
    resultNonce: "n0nce-1-0123456789",
    ...overrides,
  };
}

const runner = (mode: string, ...rest: string[]) =>
  lineRunner({ plan: { command: process.execPath, args: [CHILD_SCRIPT, mode, ...rest] } });

after(async () => {
  assert.deepEqual(host.activePids(), []);
  const kept = ledger.active().filter((row) => row.kind !== "transcript");
  assert.deepEqual(kept, [], "every process row was released");
  await assertAllGone((pid) => host.isAlive(pid), pids);
  work.remove();
});

describe("agent executor with a real child", () => {
  it("starves the child of credentials, redirects its home and reads the result file", async () => {
    const req = request("run-real-1");
    const result = await executor.run(runner("agent"), req);
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.equal(result.finalMessage, "answer to: Fix the quoted finding.");
    assert.equal(result.exitCode, 0);

    const transcript = readFileSync(path.join(work.dir, "run-real-1", "transcript.log"), "utf8");
    assert.ok(!transcript.includes("host-credential") && !transcript.includes("host-secret"));
    // The child prints one variable per line; a value too long for a
    // transcript line (a long PATH) is clipped and is not needed here.
    const env: Record<string, string> = {};
    for (const line of transcript.matchAll(/stdout +ENV (\[.*\])$/gmu)) {
      const [name, value] = JSON.parse(line[1] ?? "[]") as [string, string];
      env[name] = value;
    }
    assert.ok(Object.keys(env).length > 0, transcript);
    for (const name of ["GH_TOKEN", "HAIL_WEBHOOK_SECRET", "WIDGET_API_KEY", "DEPLOY_PASSWORD"]) {
      assert.equal(env[name], undefined, `${name} must not reach the child`);
    }
    assert.match(
      env["HAIL_RUN_MARKER"] ?? "",
      /^[0-9a-f-]{36}$/u,
      "the ledger marker is stamped on",
    );
    const home = env["HOME"] ?? env["USERPROFILE"] ?? "";
    assert.equal(home, path.join(req.scratchDir, "home"));
    assert.equal(env["TMP"], path.join(req.scratchDir, "tmp"));
    assert.ok(existsSync(path.join(req.scratchDir, "home")));
  });

  it("ends a CLI that lingers after its final answer, and counts the run as complete", async () => {
    // The parser's `final` event arms the silence-after-final limit; nothing else would end
    // this child before the wall-clock limit, which would make the run a failure.
    const result = await executor.run(
      runner("final", "all", "done"),
      request("run-real-3", { timeoutMs: 120_000 }),
    );
    assert.equal(result.postFinalKilled, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.equal(result.finalMessage, "all done");
    assert.equal(result.preservedWork, undefined);
  });

  it("offers the work of a timed-out run only after its process tree is gone", async () => {
    const result = await executor.run(runner("tree"), request("run-real-2", { timeoutMs: 3_000 }));
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.failure.class, "failed");
    assert.deepEqual(preservedWhileAlive, [false]);
  });
});
