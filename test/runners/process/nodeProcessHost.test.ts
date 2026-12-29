import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  JOB_REFUSED_ERROR,
  KILL_ATTEMPTS,
  createNodeProcessHost,
  currentRunAsIdentities,
  preserveFirstLaunchError,
} from "../../../src/runners/process/nodeProcessHost.js";
import { createCwdReader } from "../../../src/runners/process/strays.js";
import { withTrackedProcess } from "../../../src/runners/process/tracked.js";
import { createTreeKiller } from "../../../src/runners/process/tree.js";
import type { TreeKiller } from "../../../src/runners/process/tree.js";
import { JOB_LAUNCHER_SCRIPT } from "../../../src/runners/process/windowsJob.js";
import { parseConfig } from "../../../src/config/parse.js";
import { parseDuration } from "../../../src/util/duration.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { CHILD_SCRIPT, assertAllGone, childSpec, minimalEnv } from "./support.js";
import { noteStarted, tempDir, watch } from "./support.js";

const windows = process.platform === "win32";
/** Time allowed for a child to print its first line; Windows adds the job launcher's start. */
const SLOW_START_MS = windows ? 10_000 : 1_000;
const killer = createTreeKiller({ termGraceMs: 300 });
const host = createNodeProcessHost({ killer, trackIntervalMs: 100 });
const work = tempDir("hail-process-host-");
/** Every pid any test started, roots and grandchildren alike. */
const everStarted: number[] = [];

function note(pid: number | undefined): number {
  assert.ok(pid !== undefined, "the child should have started");
  everStarted.push(noteStarted(pid));
  return pid;
}

interface Echo {
  readonly args: string[];
  readonly stdin: string;
  readonly env: Record<string, string>;
  readonly cwd: string;
}

async function echo(
  command: string,
  args: readonly string[],
  extra: { stdin?: string; env?: Record<string, string> } = {},
): Promise<Echo> {
  const child = host.spawn({
    command,
    args,
    cwd: work.dir,
    env: minimalEnv(extra.env),
    ...(extra.stdin === undefined ? {} : { stdin: extra.stdin }),
  });
  note(child.pid);
  const seen = watch(child);
  const exit = await child.exited;
  assert.equal(exit.launchError, undefined);
  assert.equal(exit.exitCode, 0, seen.stderr.join("\n"));
  return JSON.parse(seen.stdout.join("")) as Echo;
}

// The proof that this file left nothing running: every pid it ever started is gone.
after(async () => {
  await host.killAll();
  assert.deepEqual(host.activePids(), []);
  await assertAllGone((pid) => host.isAlive(pid), everStarted);
  work.remove();
});

describe("node process host", () => {
  it("preserves a start or sudo error when cleanup also fails", () => {
    assert.equal(
      preserveFirstLaunchError(
        "the sudo rule was refused",
        "could not repair directory permissions",
      ),
      "the sudo rule was refused",
    );
    assert.equal(
      preserveFirstLaunchError(
        "could not start the command",
        "could not repair directory permissions",
      ),
      "could not start the command",
    );
    assert.equal(preserveFirstLaunchError(undefined, "cleanup failed"), "cleanup failed");
  });

  it("drops run-as find entries whose pid generation changed", () => {
    assert.deepEqual(
      currentRunAsIdentities("4242:1000\r\n4243:9\r\n", (pid) => (pid === 4242 ? "1000" : "10")),
      [4242],
    );
  });
  it("passes arguments as an array, delivers stdin and then closes it", async () => {
    const tricky = ["two words", 'quo"te', "$(id) `id` ; rm -rf x", "&& echo no", "%PATH%"];
    const out = await echo(process.execPath, [CHILD_SCRIPT, "echo", ...tricky], {
      stdin: "line one\nline two",
    });
    assert.deepEqual(out.args, tricky);
    assert.equal(out.stdin, "line one\nline two");
  });

  it("starts a program by its name from PATH, never one of the working directory", async () => {
    const cwd = path.join(work.dir, "checkout");
    mkdirSync(cwd);
    const planted = path.join(cwd, path.basename(process.execPath));
    writeFileSync(planted, windows ? "not a program" : "#!/bin/sh\nexit 77\n", { mode: 0o755 });
    const PATH = ["", ".", path.dirname(process.execPath)].join(path.delimiter);
    const child = host.spawn({
      ...{ command: path.basename(process.execPath, ".exe"), args: ["-p", "1"], cwd },
      env: { ...minimalEnv(), PATH },
    });
    note(child.pid);
    assert.equal((await child.exited).exitCode, 0);
  });

  it("gives the child exactly the environment in the spec", async () => {
    process.env["HAIL_TEST_HOST_ONLY"] = "must-not-leak";
    try {
      const out = await echo(process.execPath, [CHILD_SCRIPT, "echo"], {
        env: { WIDGET_MODE: "on" },
      });
      assert.equal(out.env["WIDGET_MODE"], "on");
      assert.equal(out.env["HAIL_TEST_HOST_ONLY"], undefined);
      assert.equal(out.env["HOME"], undefined);
    } finally {
      delete process.env["HAIL_TEST_HOST_ONLY"];
    }
  });

  it("splits LF and CRLF output into lines and reports the exit code", async () => {
    const child = host.spawn(childSpec("crlf"));
    note(child.pid);
    const seen = watch(child);
    const exit = await child.exited;
    assert.deepEqual(seen.stdout, ["one", "two", "three"]);
    assert.deepEqual(seen.stderr, ["warn"]);
    assert.equal(exit.exitCode, 3);
    assert.equal(exit.killReason, "none");
    assert.deepEqual(
      [exit.timedOut, exit.idleKilled, exit.postFinalKilled, exit.aborted, exit.stdoutTruncated],
      [false, false, false, false, false],
    );
  });

  it("reports a command that cannot be started as a launch error", async () => {
    const child = host.spawn(childSpec("echo", { command: "hail-no-such-command-anywhere" }));
    const exit = await child.exited;
    assert.equal(child.pid, undefined);
    assert.equal(typeof exit.launchError, "string");
    assert.equal(exit.exitCode, null);
    await child.kill();
  });

  it("does not start anything when the signal is already aborted", async () => {
    const child = host.spawn(childSpec("sleep", { signal: AbortSignal.abort() }));
    const exit = await child.exited;
    assert.equal(child.pid, undefined);
    assert.equal(exit.aborted, true);
  });

  it("kills the whole tree at the wall-clock limit", async () => {
    const child = host.spawn(childSpec("tree", { limits: { wallClockMs: SLOW_START_MS + 3_000 } }));
    const root = note(child.pid);
    const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
    const exit = await child.exited;
    assert.equal(exit.timedOut, true);
    assert.equal(exit.killReason, "timeout");
    assert.equal(exit.idleKilled, false);
    await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
  });

  it("kills a silent child at the idle limit but leaves a chatty one alone", async () => {
    const silent = host.spawn(childSpec("sleep", { limits: { idleMs: 400 } }));
    note(silent.pid);
    const silentExit = await silent.exited;
    assert.equal(silentExit.idleKilled, true);
    assert.equal(silentExit.killReason, "idle");
    assert.equal(silentExit.timedOut, false);

    // Generous limits: the first line needs a whole runtime start, which is slow on a busy machine.
    const chatty = host.spawn(
      childSpec("chatty", {
        limits: { idleMs: SLOW_START_MS + 2_000, wallClockMs: SLOW_START_MS + 4_000 },
      }),
    );
    note(chatty.pid);
    const chattyExit = await chatty.exited;
    assert.equal(chattyExit.idleKilled, false);
    assert.equal(chattyExit.timedOut, true);
  });

  it("lets a silent child go on while a process under it works, and ends it afterwards", async () => {
    const startedAt = Date.now();
    let root = 0;
    let looks = 0;
    // The table is invented: under the real child, a process that works during ten looks.
    const list: TreeKiller["list"] = () => {
      looks += 1;
      const own = { pid: root, ppid: 1, startedAtMs: startedAt, name: "agent" };
      const cpuMs = Math.min(looks, 10) * 5_000;
      return Promise.resolve([
        own,
        { pid: 999_999_999, ppid: root, startedAtMs: startedAt, cpuMs, name: "tests" },
      ]);
    };
    const invented = { ...killer, list, killPids: () => Promise.resolve() };
    const working = createNodeProcessHost({ killer: invented, trackIntervalMs: 100 });
    let signs = 0;
    const spec = { ...childSpec("sleep", { limits: { idleMs: 500 } }), onWork: () => (signs += 1) };
    const child = working.spawn(spec);
    root = note(child.pid);
    const exit = await child.exited;
    assert.equal(exit.idleKilled, true);
    assert.equal(signs, 10);
    assert.deepEqual(exit.processes, [
      { name: "agent", cpuMs: null, depth: 0 },
      { name: "tests", cpuMs: 50_000, depth: 1 },
    ]);
    assert.ok(exit.durationMs >= 1_400, `ended after ${String(exit.durationMs)} ms`);
  });

  it("goes by the open tool call where the process table cannot be read", async () => {
    const blind = { ...killer, list: () => Promise.resolve(null) };
    const host = createNodeProcessHost({ killer: blind, trackIntervalMs: 50 });
    const limits = { idleMs: 300, wallClockMs: 1_500 };
    const child = host.spawn({
      ...childSpec("sleep", { limits }),
      openCallSince: () => Date.now(),
    });
    note(child.pid);
    const exit = await child.exited;
    assert.deepEqual([exit.killReason, exit.processes], ["timeout", undefined]);
  });

  it("lets a run that keeps printing go on past 30 minutes, and ends it at the wall clock", async () => {
    // The configured defaults, on a manual clock, with a real child that never stops printing.
    const { timeout, idle_timeout } = parseConfig(minimal()).agents["helper"] ?? assert.fail();
    const clock = new FakeClock();
    const slow = createNodeProcessHost({ killer, trackIntervalMs: 0, clock });
    const child = slow.spawn(
      childSpec("chatty", {
        limits: { wallClockMs: parseDuration(timeout), idleMs: parseDuration(idle_timeout) },
      }),
    );
    note(child.pid);
    let printed = 0;
    child.onStdoutLine(() => (printed += 1));
    const state = { ended: false };
    void child.exited.then(() => (state.ended = true));
    /** Five minutes pass, and the child prints during them. */
    const step = async (): Promise<void> => {
      const before = printed;
      while (printed === before && !state.ended) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      clock.advance(5 * 60_000);
    };
    for (let minutes = 0; minutes < 115; minutes += 5) await step();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(state.ended, false, "1 h 55 min in, still printing: not stopped");
    await step();
    while (!state.ended) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      clock.advance(1000);
    }
    const exit = await child.exited;
    assert.equal(exit.killReason, "timeout");
    assert.equal(exit.idleKilled, false);
  });

  it("kills a child that is silent after its final answer, and only after markFinal", async () => {
    const child = host.spawn(childSpec("final", { limits: { postFinalMs: 300 } }));
    note(child.pid);
    const seen = watch(child);
    await seen.line(/^FINAL$/u);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(host.isAlive(note(child.pid)), true, "not armed before markFinal");
    child.markFinal();
    const exit = await child.exited;
    assert.equal(exit.postFinalKilled, true);
    assert.equal(exit.killReason, "post-final");
    assert.equal(exit.idleKilled, false);
    assert.equal(exit.aborted, false);
  });

  it("kills the tree when the signal aborts, and kill() is idempotent", async () => {
    const controller = new AbortController();
    const child = host.spawn(childSpec("tree", { signal: controller.signal }));
    const root = note(child.pid);
    const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
    controller.abort();
    const exit = await child.exited;
    assert.equal(exit.aborted, true);
    await child.kill();
    await child.kill();
    await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
    assert.equal(await host.killTree(root), false);
  });

  it("stops capturing stdout past the byte limit and marks the capture truncated", async () => {
    const child = host.spawn(childSpec("flood", { limits: { maxStdoutBytes: 8 * 1024 } }));
    note(child.pid);
    const seen = watch(child);
    const exit = await child.exited;
    assert.equal(exit.stdoutTruncated, true);
    assert.equal(exit.exitCode, 0, "the process itself keeps running to its end");
    assert.ok(!seen.stdout.includes("end"));
    assert.ok(seen.stdout.join("\n").length <= 8 * 1024);
  });

  it("applies the same kind of cap to stderr", async () => {
    const child = host.spawn(
      childSpec("flood", {
        args: [CHILD_SCRIPT, "flood", "64", "stderr"],
        limits: { maxStderrBytes: 8 * 1024 },
      }),
    );
    note(child.pid);
    const seen = watch(child);
    const exit = await child.exited;
    assert.equal(exit.stderrTruncated, true);
    assert.equal(exit.stdoutTruncated, false);
    assert.ok(seen.stderr.join("\n").length <= 8 * 1024);
    assert.deepEqual(seen.stdout, ["end"]);
  });

  it("removes a grandchild that the root left behind when it exited by itself", async () => {
    const child = host.spawn(childSpec("orphan"));
    const root = note(child.pid);
    const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
    const exit = await child.exited;
    assert.equal(exit.exitCode, 0);
    assert.equal(exit.aborted, false);
    await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
  });

  it("removes a detached grandchild when the tree is killed", async () => {
    const child = host.spawn(childSpec("detached"));
    const root = note(child.pid);
    const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
    await child.kill();
    await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
  });

  it("sweeps a detached grandchild by working directory after the root exited", async () => {
    // No periodic look here: the grandchild is found only by where it works
    // (POSIX) or by the parent id it keeps (Windows).
    const sweeping = createNodeProcessHost({
      killer,
      trackIntervalMs: 0,
      sweepCwdUnder: [work.dir],
    });
    const jobDir = path.join(work.dir, "job-1");
    mkdirSync(jobDir);
    const child = sweeping.spawn(
      childSpec("orphan", { args: [CHILD_SCRIPT, "orphan", "detached"], cwd: jobDir }),
    );
    const root = note(child.pid);
    const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
    await child.exited;
    await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
    assert.deepEqual(sweeping.activePids(), []);
  });

  it("sweeps the job's own scratch folder as well, and no folder of another job", async () => {
    const sweeping = createNodeProcessHost({
      killer,
      trackIntervalMs: 0,
      sweepCwdUnder: [work.dir],
    });
    const [checkout, scratch, other] = ["job-3/repo", "job-3/scratch", "job-4/scratch"].map(
      (name) => path.join(work.dir, ...name.split("/")),
    );
    assert.ok(checkout !== undefined && scratch !== undefined && other !== undefined);
    for (const dir of [checkout, scratch, other]) mkdirSync(dir, { recursive: true });
    for (const [works, removed] of [
      [scratch, true],
      [other, false],
    ] as const) {
      const child = sweeping.spawn(
        childSpec("orphan", {
          ...{ args: [CHILD_SCRIPT, "orphan", "detached", works], cwd: checkout },
          ownDirs: [scratch],
        }),
      );
      const root = note(child.pid);
      const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
      await child.exited;
      // Windows removes everything the job object holds, wherever it works.
      if (removed || windows) await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
      else assert.equal(host.isAlive(grandchild), true);
      if (host.isAlive(grandchild)) await host.killTree(grandchild);
    }
  });

  it("removes a leaf whose parent chain is already gone when the tree is killed", async () => {
    // Neither a process-group signal nor a walk of the tree can reach this leaf: its parent
    // exited and it detached. Windows: the job object. POSIX: the working-directory sweep.
    const sweeping = createNodeProcessHost({
      killer,
      trackIntervalMs: 0,
      sweepCwdUnder: [work.dir],
    });
    const jobDir = path.join(work.dir, "job-2");
    mkdirSync(jobDir);
    const child = sweeping.spawn(childSpec("deep", { cwd: jobDir }));
    const root = note(child.pid);
    const seen = watch(child);
    const middle = note(Number((await seen.line(/^middle:(\d+)$/u))[1]));
    const leaf = note(Number((await seen.line(/^grandchild:(\d+)$/u))[1]));
    await assertAllGone((pid) => host.isAlive(pid), [middle]);
    assert.equal(host.isAlive(leaf), true, "the leaf outlived its parent");
    await child.kill();
    await assertAllGone((pid) => host.isAlive(pid), [root, leaf]);
  });

  it("escalates to a forced kill when the child ignores the polite signal", async () => {
    const child = host.spawn(childSpec("stubborn"));
    const root = note(child.pid);
    await watch(child).line(/^ready$/u);
    await child.kill();
    await assertAllGone((pid) => host.isAlive(pid), [root]);
  });

  it("kills a tree by pid for the orphan sweep", async () => {
    const child = host.spawn(childSpec("tree"));
    const root = note(child.pid);
    const grandchild = note(Number((await watch(child).line(/^grandchild:(\d+)$/u))[1]));
    assert.equal(host.isAlive(root), true);
    assert.equal(await host.killTree(root), true);
    await child.exited;
    await assertAllGone((pid) => host.isAlive(pid), [root, grandchild]);
  });
});

describe("output printed before the first listener", () => {
  it("reaches a caller that is slow to record the pid, also when the child has ended", async () => {
    // Recording the pid reads the process's start time, which takes a PowerShell start on Windows.
    // The child is ready long before this.
    const inspect = (): Promise<{ generation: string }> =>
      new Promise((resolve) => {
        setTimeout(() => resolve({ generation: "ticks:1" }), windows ? 6_000 : 1_500);
      });
    const deps = { host, ledger: new MemoryResourceTracker(), hostName: "worker-a", inspect };
    const options = { owner: { kind: "run", id: "r1" } } as const;
    await withTrackedProcess(deps, childSpec("sleep"), options, async (child) => {
      const seen = watch(child);
      assert.deepEqual(seen.stdout, ["ready"]);
      await seen.line(/^ready$/u);
    });
    await withTrackedProcess(deps, childSpec("echo", { stdin: "hi" }), options, async (child) => {
      assert.equal((await child.exited).exitCode, 0);
      assert.match(watch(child).stdout.join("\n"), /"stdin":"hi"/u);
    });
  });
});

describe("node process host stop order", () => {
  /** The real killer, recording the order of its calls; the first listing waits to be released. */
  function recording(): { killer: TreeKiller; order: string[] } {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      order,
      killer: {
        ...killer,
        list: async () => {
          order.push("list");
          if (order.filter((step) => step === "list").length === 1) await held;
          return killer.list();
        },
        killTree: (pid) => {
          order.push("kill");
          release();
          return killer.killTree(pid);
        },
      },
    };
  }

  it("kills at once when no look is asked for", async () => {
    const { killer: spy, order } = recording();
    const quick = createNodeProcessHost({ killer: spy, trackIntervalMs: 0, lookBeforeKillMs: 0 });
    const child = quick.spawn(childSpec("sleep"));
    const pid = note(child.pid);
    await watch(child).line(/^ready$/u);
    await child.kill();
    assert.equal(order[0], "kill", "nothing is enumerated before the kill");
    await assertAllGone((p) => host.isAlive(p), [pid]);
  });

  it("never lets a slow look at the process table hold the kill back", async () => {
    const { killer: spy, order } = recording();
    const bounded = createNodeProcessHost({
      killer: spy,
      trackIntervalMs: 0,
      lookBeforeKillMs: 50,
    });
    const child = bounded.spawn(childSpec("sleep"));
    const pid = note(child.pid);
    await watch(child).line(/^ready$/u);
    await child.kill();
    assert.deepEqual(order.slice(0, 2), ["list", "kill"], "the look was started, then abandoned");
    assert.equal((await child.exited).killReason, "aborted");
    await assertAllGone((p) => host.isAlive(p), [pid]);
  });

  it("kills again by handle when the first kill does nothing", async () => {
    const deaf = createNodeProcessHost({
      killer: { ...killer, killTree: () => Promise.resolve(false) },
      trackIntervalMs: 0,
      // Long enough for a busy machine to report the end of the child.
      killConfirmMs: 1_000,
    });
    const child = deaf.spawn(childSpec("sleep"));
    const pid = noteStarted(child.pid ?? 0);
    await watch(child).line(/^ready$/u);
    await child.kill();
    const exit = await child.exited;
    assert.equal(exit.killReason, "aborted");
    assert.equal(exit.killFailed, undefined);
    await assertAllGone((p) => host.isAlive(p), [pid]);
  });

  it("gives up after three attempts, says so, and still counts the child as its own", async () => {
    let first = 0;
    const deaf = createNodeProcessHost({
      killer: { ...killer, killTree: () => ((first += 1), Promise.resolve(false)) },
      trackIntervalMs: 0,
      killConfirmMs: 50,
    });
    const child = deaf.spawn(childSpec("sleep"));
    const pid = noteStarted(child.pid ?? 0);
    await watch(child).line(/^ready$/u);
    // No real process survives this, so the kill by handle is made to do nothing.
    const byHandle = mock.method(ChildProcess.prototype, "kill", () => false);
    try {
      await child.kill();
      const exit = await child.exited;
      assert.equal(exit.killFailed, true);
      assert.equal(exit.killReason, "aborted");
      assert.equal(exit.exitCode, null);
      assert.equal(first + byHandle.mock.callCount(), KILL_ATTEMPTS);
      assert.ok(deaf.isAlive(pid), "the process is really still there");
      assert.ok(deaf.activePids().includes(pid), "a process that is still there is not forgotten");
    } finally {
      byHandle.mock.restore();
    }
    process.kill(pid, "SIGKILL");
    await assertAllGone((p) => host.isAlive(p), [pid]);
    // The exit event can come a little after the system stops listing the process.
    for (let tries = 0; tries < 200 && deaf.activePids().includes(pid); tries += 1) await sleep(25);
    assert.ok(!deaf.activePids().includes(pid), "it is forgotten once it has ended");
  });

  it("does not kill by pid once the root ended during the look", async () => {
    let killed = 0;
    let looks = 0;
    let pid = 0;
    const late = createNodeProcessHost({
      killer: {
        ...killer,
        list: async () => {
          looks += 1;
          if (looks > 1) return killer.list();
          process.kill(pid, "SIGKILL");
          await assertAllGone((p) => host.isAlive(p), [pid]);
          await new Promise((resolve) => setTimeout(resolve, 200));
          return null;
        },
        killTree: (target) => {
          killed += 1;
          return killer.killTree(target);
        },
      },
      trackIntervalMs: 0,
      lookBeforeKillMs: 15_000,
    });
    const child = late.spawn(childSpec("sleep"));
    pid = note(child.pid);
    await watch(child).line(/^ready$/u);
    await child.kill();
    assert.equal(killed, 0, "the pid may belong to another process by now");
  });

  it("has no working-directory sweep on Windows at all", () => {
    const exec = (): Promise<never> => Promise.reject(new Error("must not be called"));
    assert.equal(createCwdReader("win32", exec), null);
    assert.notEqual(createCwdReader("linux", exec), null);
  });

  it("passes a child's imitation of the launcher notice through as ordinary output", async () => {
    let told = 0;
    const strict = createNodeProcessHost({ killer, onJobUnavailable: () => told++ });
    const child = strict.spawn(childSpec("claim"));
    note(child.pid);
    const seen = watch(child);
    const exit = await child.exited;
    assert.equal(exit.launchError, undefined);
    assert.equal(exit.exitCode, 0);
    assert.deepEqual(seen.stdout, ["claimed"]);
    assert.deepEqual(
      seen.stderr.map((line) => line.trim()),
      ["hail-job: unavailable", "hail-job: unavailable"],
      "the nonce is not in the child's environment, and its lines reach the caller",
    );
    assert.equal(told, 0);
  });
});

describe("node process host without a job object", { skip: !windows }, () => {
  // A launcher that cannot create its job: the function it calls was never declared.
  const broken = JOB_LAUNCHER_SCRIPT.replace("CreateJobObjectW = ", "NoSuchJobFunctionW = ");

  it("does not start the command", async () => {
    assert.notEqual(broken, JOB_LAUNCHER_SCRIPT);
    let told = 0;
    const strict = createNodeProcessHost({
      killer,
      windowsJobScript: broken,
      onJobUnavailable: () => told++,
    });
    const child = strict.spawn(childSpec("echo"));
    note(child.pid);
    const seen = watch(child);
    const exit = await child.exited;
    assert.equal(exit.launchError, JOB_REFUSED_ERROR);
    assert.equal(exit.exitCode, null);
    assert.deepEqual(seen.stdout, [], "the command never ran");
    assert.deepEqual(seen.stderr, [], "the notice is the host's, not the caller's");
    assert.equal(told, 1);
  });

  it("runs the command anyway only in best-effort mode", async () => {
    let told = 0;
    const lenient = createNodeProcessHost({
      killer,
      windowsJob: "best-effort",
      windowsJobScript: broken,
      onJobUnavailable: () => told++,
    });
    const child = lenient.spawn(childSpec("echo"));
    note(child.pid);
    const exit = await child.exited;
    assert.equal(exit.launchError, undefined);
    assert.equal(exit.exitCode, 0);
    assert.equal(told, 1);
  });
});

describe("node process host on Windows shims", { skip: !windows }, () => {
  const nodeDir = path.dirname(process.execPath);
  const env = { PATH: `${work.dir};${nodeDir};${process.env["PATH"] ?? ""}` };

  it("runs a batch shim through cmd.exe with every argument intact", async () => {
    writeFileSync(
      path.join(work.dir, "widget-tool.cmd"),
      `@echo off\r\n"${process.execPath}" "${CHILD_SCRIPT}" echo %*\r\n`,
    );
    const tricky = ["two words", 'quo"te', "a&b", "a|b", "%PATH%", "car^et", "(paren)", "x;y,z"];
    const out = await echo("widget-tool", tricky, { env });
    assert.deepEqual(out.args, tricky);
  });

  it("starts Node directly for a package-manager launcher shim", async () => {
    writeFileSync(
      path.join(work.dir, "widget-cli.js"),
      `import(${JSON.stringify(new URL(`file:///${CHILD_SCRIPT.replaceAll("\\", "/")}`).href)});\n`,
    );
    writeFileSync(
      path.join(work.dir, "widget-shim.cmd"),
      '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\widget-cli.js" %*\r\nnode\r\n',
    );
    // The shim itself is broken on purpose (no %_prog%): only the direct route can work.
    const out = await echo("widget-shim", ["echo", "two words", "%PATH%"], { env });
    assert.deepEqual(out.args, ["two words", "%PATH%"]);
  });

  it("runs a PowerShell script shim", async () => {
    writeFileSync(
      path.join(work.dir, "widget-ps.ps1"),
      `& "${process.execPath}" "${CHILD_SCRIPT}" echo @args\r\nexit $LASTEXITCODE\r\n`,
    );
    const out = await echo(path.join(work.dir, "widget-ps.ps1"), ["plain", "two words"], { env });
    assert.deepEqual(out.args, ["plain", "two words"]);
  });
});
