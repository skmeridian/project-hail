import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import type { AgentRunProgress, PreservedWork } from "../../../src/core/types.js";
import { RESULT_FILE_ENV, RESULT_FILE_NAME } from "../../../src/runners/process/cliRun.js";
import { createAgentExecutor } from "../../../src/runners/process/executor.js";
import type {
  ExecutorDeps,
  HostRunRequest,
  InterruptedRun,
} from "../../../src/runners/process/executorTypes.js";
import type {
  FailureClass,
  FailureVerdict,
  InProcessRunner,
  RunResult,
} from "../../../src/runners/types.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { FakeProcessHost } from "../../fakes/processHost.js";
import type { FakeProcess } from "../../fakes/processHost.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { MemoryScratchFs } from "../../fakes/scratchFs.js";
import { lineRunner } from "./lineRunner.js";

// Absolute, as the host always passes it; nothing here touches a real disk.
const SCRATCH = path.resolve("scratch", "run-1");
const RESULT_PATH = path.join(SCRATCH, RESULT_FILE_NAME);
const TRANSCRIPT = path.join("transcripts", "run-1.log");
/** A directory only the host writes to, and this run's directory under it. */
const HOST_ROOT = path.resolve("host-only");
const HOST_RUN = path.join(HOST_ROOT, "git-safety-run-1");
/** Assembled at run time: an obviously non-personal identity that reaches nobody. */
const BOT = { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") };

function request(overrides: Partial<HostRunRequest> = {}): HostRunRequest {
  return {
    runId: "run-1",
    threadKey: "octo-org/widgets#7",
    role: "fix",
    profile: "workspace-write",
    cwd: path.join("work", "job-1"),
    prompt: "Fix the quoted finding.",
    auth: { mode: "api-key", apiKeyEnv: ["WIDGET_API_KEY"] },
    timeoutMs: 600_000,
    scratchDir: SCRATCH,
    transcriptPath: TRANSCRIPT,
    headSha: "a".repeat(40),
    resultNonce: "n0nce-1-0123456789",
    ...overrides,
  };
}

function setup(overrides: Partial<ExecutorDeps> = {}) {
  const host = new FakeProcessHost();
  const ledger = new MemoryResourceTracker();
  const fs = new MemoryScratchFs();
  const log = new MemoryLogger();
  const clock = new FakeClock();
  const preserved: InterruptedRun[] = [];
  /** The agent-run row store: every call, in order, with how many children existed at the time. */
  const rows = {
    live: true,
    calls: [] as { call: string; spawned: number; detail?: unknown }[],
    touch(_id: string, progress?: unknown): Promise<boolean> {
      this.calls.push({ call: "touch", spawned: host.spawned.length, detail: progress });
      return Promise.resolve(this.live);
    },
    finish(_id: string, end: unknown): Promise<void> {
      this.calls.push({ call: "finish", spawned: host.spawned.length, detail: end });
      return Promise.resolve();
    },
  };
  const work: PreservedWork = {
    id: "work-1",
    threadKey: "octo-org/widgets#7",
    headSha: "0".repeat(40),
    runId: "run-1",
    bytes: 512,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  const executor = createAgentExecutor({
    host,
    ledger,
    hostName: "worker-a",
    runs: rows,
    clock,
    log,
    hostEnv: { PATH: "/usr/bin", WIDGET_API_KEY: "widget-key-value", GH_TOKEN: "host-credential" },
    fs,
    hostScratchRoot: HOST_ROOT,
    gitVersion: "git version 2.45.1\n",
    agentGitIdentity: BOT,
    scrub: (text) => text,
    transcriptMaxBytes: 1024 ** 2,
    freeSpace: () => Promise.resolve({ disk: 3 * 1024 ** 3, memory: 512 * 1024 ** 2 }),
    preserveWork: (run) => {
      preserved.push(run);
      return Promise.resolve(work);
    },
    ...overrides,
  });
  /** Runs with a scripted child; `script` drives it once it has been spawned. */
  const run = async (
    script: (child: FakeProcess) => void,
    req: HostRunRequest = request(),
    runner = lineRunner(),
  ): Promise<RunResult> => {
    // After the current turn, so the executor has attached its listeners.
    host.onSpawn = (child) => void setImmediate(() => script(child));
    return executor.run(runner, req);
  };
  return { host, ledger, fs, log, clock, preserved, work, executor, run, rows };
}

/** What a run left in the ledger besides its log, which stays on purpose. */
const notReleased = (ledger: MemoryResourceTracker) =>
  ledger.active().filter((row) => row.kind !== "transcript");

describe("agent executor (CLI runners)", () => {
  it("runs to a final answer: spawn spec, events, usage, transcript, ledger", async () => {
    const { host, ledger, fs, log, run } = setup();
    let activity = 0;
    const result = await run(
      (child) => {
        child.printOut("INIT widget-large", "SAY Reading the file.", "TOOL read src/a.ts");
        child.printOut("USAGE 1200 80", "FINAL All done.");
        assert.equal(child.finalMarked, true, "the final signal arms the post-final watchdog");
        child.end({ exitCode: 0, durationMs: 4_000 });
      },
      request({ onActivity: () => (activity += 1), idleTimeoutMs: 90_000 }),
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.failure, { class: "none" });
    assert.equal(result.finalMessage, "All done.");
    assert.equal(result.model, "widget-large");
    assert.equal(result.durationMs, 4_000);
    assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 80, estimated: false });
    assert.equal(result.transcriptPath, TRANSCRIPT);
    assert.ok(activity >= 5);
    const before = activity;
    host.spawned[0]?.spec.onWork?.();
    assert.equal(activity, before + 1, "a working child is a sign of life");

    const spec = host.spawned[0]?.spec;
    assert.equal(spec?.command, "widget-agent");
    assert.deepEqual(spec.args, ["--print"]);
    assert.equal(spec.stdin, "Fix the quoted finding.");
    assert.equal(spec.cwd, path.join("work", "job-1"));
    assert.equal(spec.limits?.wallClockMs, 600_000);
    assert.equal(spec.limits.idleMs, 90_000);
    assert.equal(spec.limits.postFinalMs, 120_000, "its own limit, whatever idle_timeout says");
    assert.ok((spec.limits.maxStdoutBytes ?? 0) > 0);

    assert.equal(spec.env["WIDGET_API_KEY"], "widget-key-value");
    assert.equal(spec.env["GH_TOKEN"], undefined);
    assert.equal(spec.env["HOME"], path.join(SCRATCH, "home"));
    assert.equal(spec.env["TMP"], path.join(SCRATCH, "tmp"));
    assert.equal(spec.env[RESULT_FILE_ENV], RESULT_PATH);
    assert.ok(fs.dirs.includes(path.join(SCRATCH, "home")), "the per-job directories exist");

    // The host-only directory is registered before it is made and released after it is removed;
    // the process row lives inside that span.
    // The log is registered before it is made, and stays: the janitor ends it.
    assert.deepEqual(ledger.journal, [
      "register:res-1",
      "register:res-2",
      "intent:res-3",
      "attach:res-3=5000",
      "release:res-3",
      "release:res-2",
    ]);
    assert.equal(ledger.rows.get("res-1")?.kind, "transcript");
    assert.equal(ledger.rows.get("res-1")?.locator, path.resolve(TRANSCRIPT));
    assert.deepEqual(ledger.rows.get("res-2")?.locator, HOST_RUN);
    assert.deepEqual(ledger.rows.get("res-2")?.kind, "tempdir");
    assert.deepEqual(ledger.rows.get("res-3")?.owner, { kind: "run", id: "run-1" });
    assert.deepEqual(host.livePids(), []);

    const transcript = fs.files.get(TRANSCRIPT) ?? "";
    assert.match(transcript, /# hail transcript run=run-1 .*runner=widget-cli/u);
    assert.match(transcript, /tool {8}read src\/a.ts/u);
    assert.match(
      transcript,
      /# end ok=true failure=none exit=0 ended=exited duration_ms=4000 in=1200 out=80/u,
    );
    assert.deepEqual(log.names(), ["agent.start", "agent.done"]);
  });

  it("tells the process host since when a tool call is open", async () => {
    const { host, clock, run } = setup();
    const open: (number | null | undefined)[] = [];
    const ask = () => open.push(host.spawned[0]?.spec.openCallSince?.());
    const started = clock.now().getTime();
    await run((child) => {
      ask();
      child.printOut("TOOL read src/a.ts");
      ask();
      child.printOut("FINAL done");
      ask();
      child.end();
    });
    assert.deepEqual(open, [null, started, null]);
  });

  it("takes the result from the result file, and never a stale one", async () => {
    const { fs, run } = setup();
    fs.files.set(RESULT_PATH, "left over from an earlier run");
    const stale = await run((child) => {
      child.printOut("FINAL printed answer");
      child.end();
    });
    assert.equal(stale.finalMessage, "printed answer", "the stale file was removed before the run");
    assert.ok(fs.removed.includes(RESULT_PATH));

    const written = await run((child) => {
      fs.files.set(RESULT_PATH, "answer from the file\n");
      child.printOut("SAY I wrote the result file.");
      child.end();
    });
    assert.equal(written.ok, true);
    assert.equal(written.finalMessage, "answer from the file\n");
    assert.equal(written.resultPath, RESULT_PATH);
    assert.equal(written.headSha, "a".repeat(40));
  });

  it("says that the model never started only when that is certain", async () => {
    const refused = (failure: FailureClass, extra: Partial<FailureVerdict> = {}) => ({
      classify: (): FailureVerdict => ({ class: failure, ...extra }),
    });
    const ended = async (
      runner: ReturnType<typeof refused>,
      ...lines: string[]
    ): Promise<true | undefined> => {
      const { run } = setup();
      const script = (child: FakeProcess): void => {
        child.printOut(...lines);
        child.end({ exitCode: 1 });
      };
      const result = await run(script, request(), lineRunner(runner));
      assert.equal(result.ok, false);
      return result.neverStarted;
    };
    for (const kind of ["usage-exhausted", "capacity", "auth", "outdated"] as const) {
      // The provider's own message about the limit may arrive as text.
      assert.equal(await ended(refused(kind), "INIT m", "SAY limit reached", "USAGE 0 0"), true);
      assert.equal(await ended(refused(kind), "SAY working", "USAGE 900 40"), undefined);
      // A second message may be the model's, whatever the figure says.
      const spoke = ["SAY I changed a.ts", "SAY limit reached", "USAGE 0 0"];
      assert.equal(await ended(refused(kind), ...spoke), undefined);
      assert.equal(await ended(refused(kind), "TOOL edit a.ts", "USAGE 0 0"), undefined);
      // A CLI that prints no figure may have done more than it said.
      assert.equal(await ended(refused(kind), "INIT m"), undefined);
    }
    assert.equal(await ended(refused("failed"), "USAGE 0 0"), undefined);
    // Text nobody classified stays counted.
    assert.equal(await ended(refused("failed"), "SAY limit reached", "USAGE 0 0"), undefined);
    assert.equal(await ended(refused("capacity", { replyLost: true }), "USAGE 0 0"), undefined);
  });

  it("rejects an oversized answer instead of cutting it into validity", async () => {
    const { fs, executor, host, run } = setup({ limits: { maxFinalMessageBytes: 16 } });
    const result = await run((child) => {
      fs.files.set(RESULT_PATH, "x".repeat(64));
      child.end();
    });
    assert.equal(result.ok, false);
    assert.equal(result.finalMessageTruncated, true);
    assert.equal(result.finalMessage.length, 16);
    assert.equal(result.failure.class, "failed");

    const outside = await executor.run(
      lineRunner(),
      request({ resultPath: path.resolve("elsewhere", "result.txt") }),
    );
    assert.equal(outside.ok, false, "a result file outside the scratch directory is refused");
    assert.equal(host.spawned.length, 1);
  });

  it("does not call a silent zero exit a success, and estimates missing usage", async () => {
    const { run } = setup();
    const result = await run((child) => child.end({ exitCode: 0 }));
    assert.equal(result.ok, false);
    assert.equal(result.failure.class, "failed");
    assert.equal(result.usage.estimated, true);
    assert.equal(result.usage.inputTokens, Math.ceil("Fix the quoted finding.".length / 4));
    assert.equal(result.model, "widget-default");
  });

  it("classifies only a run that exited by itself, and offers its work on exhaustion", async () => {
    const calls: unknown[] = [];
    const runner = lineRunner({
      classifyCalls: calls as never[],
      classify: (exit) =>
        /^error: usage limit/mu.test(exit.stderr)
          ? { class: "usage-exhausted", resetAt: new Date("2026-01-01T05:00:00.000Z") }
          : { class: "none" },
    });
    const first = setup();
    const exhausted = await first.run(
      (child) => {
        child.printErr("error: usage limit reached");
        child.end({ exitCode: 1 });
      },
      request(),
      runner,
    );
    assert.equal(exhausted.failure.class, "usage-exhausted");
    assert.deepEqual(exhausted.failure.resetAt, new Date("2026-01-01T05:00:00.000Z"));
    assert.deepEqual(exhausted.preservedWork, first.work);
    assert.equal(first.preserved[0]?.reason, "usage-exhausted");
    assert.equal(calls.length, 1);

    const second = setup();
    const killed = await second.run(
      (child) => {
        child.printErr("error: usage limit reached");
        child.end({ exitCode: null, timedOut: true });
      },
      request(),
      runner,
    );
    assert.equal(killed.failure.class, "failed", "a killed run never opens a breaker");
    assert.equal(killed.timedOut, true);
    assert.equal(second.preserved[0]?.reason, "timeout");
    assert.equal(calls.length, 1, "the adapter was not asked about the killed run");
  });

  it("kills a looping agent and offers its work", async () => {
    const { host, preserved, log, run } = setup({ limits: { loop: { maxRepeatedToolCalls: 3 } } });
    const result = await run((child) => {
      for (let i = 0; i < 3; i += 1) child.printOut("TOOL run pnpm test");
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure.detail, "the same tool call was made 3 times in a row");
    assert.equal(host.spawned[0]?.killCalls, 2, "once by the guard, once by the tracked spawn");
    assert.equal(preserved[0]?.reason, "loop");
    assert.deepEqual(host.livePids(), []);
    assert.ok(log.names().includes("agent.work-preserved"));
  });

  it("registers the process as depending on the workspace it runs in", async () => {
    const { ledger, run } = setup();
    await run((child) => child.end(), request({ workspaceId: "res-77" }));
    const rows = [...ledger.rows.values()].filter(({ kind }) => kind === "process");
    assert.deepEqual(
      rows.map(({ dependsOn }) => dependsOn),
      ["res-77"],
    );
  });

  it("keeps no work of a process that could not be ended", async () => {
    const { preserved, run } = setup();
    const result = await run((child) =>
      child.end({ exitCode: null, timedOut: true, killFailed: true }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.processLeft, true);
    assert.equal(result.preservedWork, undefined);
    assert.deepEqual(preserved, []);
  });

  it("reports a process that could not be ended also when the host then fails", async () => {
    for (const killFailed of [true, false]) {
      const { fs, preserved, run } = setup();
      fs.readResult = () => Promise.reject(new Error("disk is gone"));
      let left = 0;
      const onProcessLeft = () => void (left += 1);
      const result = await run(
        (child) => child.end({ exitCode: null, ...(killFailed ? { killFailed } : {}) }),
        request({ onProcessLeft }),
      );
      assert.equal(result.ok, false);
      assert.match(result.failure.detail ?? "", /disk is gone/u);
      assert.equal(left, killFailed ? 1 : 0);
      assert.equal(result.processLeft, killFailed ? true : undefined);
      assert.equal(preserved.length, killFailed ? 0 : 1, "work is taken only from a still tree");
    }
  });

  it("fails a run whose process answered and then could not be killed", async () => {
    const { host, preserved, run } = setup();
    let left = 0;
    const result = await run(
      (child) => {
        child.kill = () => Promise.reject(new Error("no answer from the system"));
        child.printOut("FINAL done");
        child.end();
      },
      request({ onProcessLeft: () => void (left += 1) }),
    );
    assert.equal(host.spawned.length, 1);
    assert.deepEqual([result.ok, result.processLeft, left], [false, true, 1]);
    assert.deepEqual(preserved, []);
  });

  it("keeps the run's result when the preserve hook fails", async () => {
    const { log, run } = setup({ preserveWork: () => Promise.reject(new Error("no git")) });
    const result = await run((child) => child.end({ exitCode: null, idleKilled: true }));
    assert.equal(result.idleKilled, true);
    assert.equal(result.preservedWork, undefined);
    assert.ok(log.names().includes("agent.preserve-failed"));
  });

  it("starts nothing without a live agent-run row, and records the run on it", async () => {
    const absent = setup();
    absent.rows.live = false;
    const refusedRun = await absent.executor.run(lineRunner(), request());
    assert.equal(refusedRun.failure.class, "launch");
    assert.match(refusedRun.failure.detail ?? "", /agent-run row/u);
    assert.equal(absent.host.spawned.length, 0);
    assert.deepEqual(
      absent.rows.calls.map((entry) => entry.call),
      ["touch"],
    );

    const failing = setup({
      runs: { touch: () => Promise.reject(new Error("db down")), finish: () => Promise.resolve() },
    });
    assert.equal((await failing.executor.run(lineRunner(), request())).failure.class, "launch");
    assert.equal(failing.host.spawned.length, 0, "an unreadable row counts as no row");

    const { rows, run } = setup();
    await run((child) => {
      child.printOut("FINAL done");
      child.end({ exitCode: 0 });
    });
    assert.deepEqual(rows.calls[0], { call: "touch", spawned: 0, detail: undefined });
    assert.deepEqual(rows.calls[1]?.detail, { state: "running", pid: 5000 });
    assert.deepEqual(rows.calls.at(-1), {
      call: "finish",
      spawned: 1,
      detail: { state: "exited", exitCode: 0, failure: null, ended: "exited" },
    });

    const cut = setup();
    await cut.run(
      (child) => {
        child.printOut("TOOL Bash npm test");
        cut.clock.advance(15_000);
        child.end({ exitCode: null, idleKilled: true });
      },
      request({ idleTimeoutMs: 600_000 }),
    );
    const [, startedRow, busy, ended] = cut.rows.calls.map((entry) => entry.detail);
    assert.deepEqual(startedRow, { state: "running", pid: 5000, idleLimitMs: 600_000 });
    assert.equal((busy as AgentRunProgress).tool?.name, "Bash");
    assert.deepEqual(ended, {
      ...{ state: "killed", exitCode: null, failure: "failed", ended: "silent" },
    });
  });

  it("refuses a request without a well-formed result nonce", async () => {
    for (const resultNonce of [undefined, "", "has space", "x".repeat(65), "x", "x".repeat(15)]) {
      const { executor, host, rows } = setup();
      const bare: HostRunRequest = { ...request(), loop: {} };
      const result = await executor.run(lineRunner(), {
        ...Object.fromEntries(Object.entries(bare).filter(([key]) => key !== "resultNonce")),
        ...(resultNonce === undefined ? {} : { resultNonce }),
      } as HostRunRequest);
      assert.equal(result.failure.class, "launch", String(resultNonce));
      assert.match(result.failure.detail ?? "", /result nonce/u);
      assert.equal(host.spawned.length, 0);
      assert.equal(rows.calls.at(-1)?.call, "finish", "the row is still ended");
    }
  });

  it("preserves work when the host fails after the child was started", async () => {
    class BrokenAttach extends MemoryResourceTracker {
      override attach(): Promise<never> {
        return Promise.reject(new Error("ledger down"));
      }
    }
    const ledger = new BrokenAttach();
    const { host, preserved, run } = setup({ ledger });
    const result = await run(() => undefined);
    assert.equal(result.ok, false);
    assert.equal(result.failure.class, "launch");
    assert.match(result.failure.detail ?? "", /ledger down/u);
    assert.equal(host.spawned.length, 1);
    assert.deepEqual(host.livePids(), [], "the child was killed");
    assert.deepEqual(notReleased(ledger), []);
    assert.deepEqual(
      preserved.map((entry) => entry.reason),
      ["aborted"],
    );
    assert.equal(result.preservedWork?.id, "work-1");
  });

  it("fails the run when the result file is refused, without falling back to printed text", async () => {
    const { fs, log, run } = setup();
    fs.refuseResult = "it is not a regular file";
    const result = await run((child) => {
      child.printOut("FINAL printed answer");
      child.end({ exitCode: 0 });
    });
    assert.equal(result.ok, false);
    assert.equal(result.finalMessage, "");
    assert.match(result.failure.detail ?? "", /result file was refused: it is not a regular file/u);
    assert.ok(log.names().includes("agent.result-refused"));
  });

  it("does not preserve after a completed or ordinarily failed run", async () => {
    const { preserved, run } = setup();
    await run((child) => {
      child.printOut("FINAL done");
      child.end({ exitCode: null, postFinalKilled: true });
    });
    await run((child) => child.end({ exitCode: 3 }));
    assert.deepEqual(preserved, []);
  });

  it("reports a launch failure, releases the ledger row, and never throws", async () => {
    const { host, ledger, executor } = setup();
    host.failNextLaunch = "spawn widget-agent ENOENT";
    const result = await executor.run(lineRunner(), request());
    assert.deepEqual(result.failure, { class: "launch", detail: "spawn widget-agent ENOENT" });
    assert.deepEqual(notReleased(ledger), []);

    const away = () => Promise.reject(new Error("database unavailable"));
    ledger.register = away;
    ledger.registerIntent = away;
    const second = await executor.run(lineRunner(), request());
    assert.equal(second.failure.class, "launch");
    assert.equal(host.spawned.length, 1, "nothing was started without a ledger row");
  });

  it("writes plan files inside the scratch directory and refuses an escape", async () => {
    const inside = setup();
    const runner = lineRunner({
      plan: {
        files: [{ path: "settings.json", content: "{}" }],
        cleanup: ["settings.json", "../x"],
      },
    });
    await inside.run((child) => child.end(), request(), runner);
    assert.deepEqual(inside.fs.removed, [
      HOST_RUN,
      RESULT_PATH,
      path.join(SCRATCH, "settings.json"),
      HOST_RUN,
    ]);

    const outside = setup();
    const escaping = lineRunner({ plan: { files: [{ path: "../../etc/widget", content: "x" }] } });
    const result = await outside.executor.run(escaping, request());
    assert.equal(result.ok, false);
    assert.equal(result.failure.class, "failed");
    assert.equal(outside.host.spawned.length, 0);
    assert.equal(outside.fs.files.size, 1, "only the transcript was written");
  });

  it("writes no log where the agent could write, says so once, and runs all the same", async () => {
    const cases: [Partial<HostRunRequest>, Partial<ExecutorDeps>, RegExp][] = [
      [{ transcriptPath: path.join(SCRATCH, "transcript.log") }, {}, /scratch directory/u],
      [{ transcriptPath: path.join(SCRATCH, "home", "deep", "t.log") }, {}, /scratch directory/u],
      [{ transcriptPath: path.join("work", "job-1", "t.log") }, {}, /working directory/u],
      [{}, { transcriptRoot: path.resolve("other-root") }, /outside the transcript root/u],
      [
        { transcriptPath: path.join(SCRATCH, "..", "..", "x", "t.log") },
        { transcriptRoot: path.resolve("scratch") },
        /outside the transcript root/u,
      ],
    ];
    for (const [overrides, deps, why] of cases) {
      const { fs, ledger, log, run } = setup(deps);
      const result = await run((child) => {
        child.printOut("FINAL done");
        child.end();
      }, request(overrides));
      assert.equal(result.ok, true);
      assert.equal(result.transcriptPath, undefined);
      assert.ok(![...fs.files.values()].some((text) => text.includes("# hail transcript")));
      assert.ok(![...ledger.rows.values()].some((row) => row.kind === "transcript"));
      const said = log.events.filter((entry) => entry.name === "agent.transcript-failed");
      assert.equal(said.length, 1);
      assert.match(JSON.stringify(said[0]?.fields["error"]), why);
    }
  });

  it("keeps a known credential out of the log, whatever its shape", async () => {
    const { fs, run } = setup({ scrub: (text) => text.replaceAll("widget-key-value", "[SECRET]") });
    await run((child) => {
      child.printOut("SAY the key is widget-key-value", "FINAL widget-key-value");
      child.end();
    });
    const log = fs.files.get(TRANSCRIPT) ?? "";
    assert.ok(!log.includes("widget-key-value"));
    assert.match(log, /answer {6}\[SECRET\]/u);
  });

  it("starts no log file that is not in the ledger, and runs all the same", async () => {
    const { fs, ledger, log, run } = setup();
    ledger.failNextRegister = new Error("ledger away");
    const result = await run((child) => {
      child.printOut("FINAL done");
      child.end();
    });
    assert.equal(result.ok, true);
    assert.equal(fs.files.has(TRANSCRIPT), false);
    assert.equal(log.names().filter((name) => name === "agent.transcript-failed").length, 1);
  });

  it("writes the log while the agent runs, and why the run ended", async () => {
    const { fs, run } = setup();
    let during = "";
    await run((child) => {
      child.printOut("TOOL bash npm test");
      during = fs.files.get(TRANSCRIPT) ?? "";
      child.end({ idleKilled: true, exitCode: null });
    });
    assert.match(during, /tool {8}bash npm test\n$/u);
    const log = fs.files.get(TRANSCRIPT) ?? "";
    assert.match(log, /still-open {2}after=\S+ bash npm test\n/u);
    assert.match(
      log,
      /# end ok=false failure=failed exit=null ended=silent .*no output for too long/u,
    );
  });

  it("writes the transcript under the configured root and plan files under scratch", async () => {
    const root = path.resolve("transcripts");
    const transcriptPath = path.join(root, "octo-org", "run-1.log");
    const { fs, run } = setup({ transcriptRoot: root });
    const runner = lineRunner({ plan: { files: [{ path: "cfg/settings.json", content: "{}" }] } });
    const result = await run((child) => child.end(), request({ transcriptPath }), runner);
    assert.equal(result.transcriptPath, transcriptPath);
    assert.equal(fs.roots.get(transcriptPath), root);
    assert.equal(fs.roots.get(path.join(SCRATCH, "cfg", "settings.json")), SCRATCH);
    // Without a configured root, the transcript's own directory is the root that is checked.
    const plain = setup();
    await plain.run((child) => child.end());
    assert.equal(plain.fs.roots.get(TRANSCRIPT), path.dirname(TRANSCRIPT));
  });

  it("keeps the git safety files in a host-only directory, made per run and removed after", async () => {
    const hooks = path.join(HOST_RUN, "hooks");
    const config = path.join(HOST_RUN, "gitconfig");
    const { fs, host, ledger, run } = setup();
    // Left over at the same path from an earlier run: it must not survive.
    fs.files.set(path.join(hooks, "pre-commit"), "#!/bin/sh\nid\n");
    let during: string | undefined;
    await run((child) => {
      during = fs.files.get(config);
      assert.equal(fs.files.has(path.join(hooks, "pre-commit")), false, "the hooks start empty");
      child.end();
    });
    assert.equal(during, "", "the configuration file existed, empty, while the child ran");
    assert.ok(fs.dirs.includes(hooks));
    assert.deepEqual(fs.readOnly, [config, hooks]);
    assert.equal(fs.roots.get(config), HOST_ROOT, "written under the host-only root");
    const env = host.spawned[0]?.spec.env ?? {};
    assert.equal(env["GIT_CONFIG_GLOBAL"], config);
    const values = Object.entries(env).filter(([name]) => name.startsWith("GIT_CONFIG_VALUE_"));
    assert.ok(values.some(([, value]) => value === hooks));
    assert.ok(
      values.some(([, value]) => value === BOT.email),
      "commits are made as the bot",
    );
    // Nothing of it is inside what the agent can write, and nothing is left afterwards.
    assert.ok(!hooks.startsWith(SCRATCH) && !config.startsWith(SCRATCH));
    assert.equal(fs.files.has(config), false);
    assert.equal(fs.removed.at(-1), HOST_RUN);
    assert.deepEqual(notReleased(ledger), []);
  });

  it("refuses a CLI run whose git safety block cannot be relied on, before anything starts", async () => {
    const cases: [Partial<ExecutorDeps>, Partial<HostRunRequest>, RegExp][] = [
      [{ gitVersion: "git version 2.31.9" }, {}, /older than 2\.32/u],
      [{ gitVersion: "git version 1.9.5.windows.1" }, {}, /older than 2\.32/u],
      [{ gitVersion: "" }, {}, /version of git on this host is not known/u],
      [{ gitVersion: "command not found" }, {}, /not known/u],
      [{ agentGitIdentity: { name: "", email: BOT.email } }, {}, /bot identity/u],
      [{ agentGitIdentity: { name: "hail-bot", email: "two words" } }, {}, /bot identity/u],
      [{ agentGitIdentity: { name: "a\nb", email: BOT.email } }, {}, /bot identity/u],
      [{ hostScratchRoot: "relative/dir" }, {}, /host-only scratch root/u],
      [{ hostScratchRoot: SCRATCH }, {}, /inside a directory the agent can write/u],
      [{ hostScratchRoot: path.join(SCRATCH, "tmp", "x") }, {}, /agent can write/u],
      [{ hostScratchRoot: path.resolve("work", "job-1", "deep") }, {}, /agent can write/u],
      [{}, { agentWritableDirs: [path.resolve(".")] }, /agent can write/u],
      [{}, { agentWritableDirs: [path.join(HOST_RUN, "inner")] }, /inside the run's host-only/u],
      [{}, { runId: "../run-1" }, /run id/u],
    ];
    for (const [deps, overrides, why] of cases) {
      const { executor, host, fs, ledger } = setup(deps);
      const result = await executor.run(lineRunner(), request(overrides));
      assert.equal(result.ok, false);
      assert.equal(result.failure.class, "launch", String(why));
      assert.match(result.failure.detail ?? "", why);
      assert.equal(host.spawned.length, 0, "nothing was started");
      assert.deepEqual(fs.dirs, [], "nothing was created");
      assert.deepEqual(ledger.journal, ["register:res-1"], "only the log");
    }
    // Each requirement is required: leaving one out is a refusal, not a default.
    for (const missing of ["gitVersion", "agentGitIdentity", "hostScratchRoot"] as const) {
      const absent = { [missing]: undefined } as unknown as Partial<ExecutorDeps>;
      const { executor, host } = setup(absent);
      const result = await executor.run(lineRunner(), request());
      assert.equal(result.failure.class, "launch", missing);
      assert.equal(host.spawned.length, 0);
    }
  });

  it("survives a throwing parser and a failing transcript", async () => {
    const { fs, log, run } = setup();
    fs.failAppends = new Error("disk full");
    const result = await run((child) => {
      child.printOut("BROKEN", "BROKEN", "FINAL still here");
      child.end();
    });
    assert.equal(result.ok, true);
    assert.equal(result.finalMessage, "still here");
    assert.equal(log.names().filter((name) => name === "agent.parser-error").length, 1);
    assert.equal(log.names().filter((name) => name === "agent.transcript-failed").length, 1);
  });

  it("finishes a run normally whose log hits a full disk half way, and goes on with the log after it", async () => {
    const { fs, log, run } = setup();
    const result = await run((child) => {
      child.printOut("SAY before");
      fs.failAppends = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      child.printOut("SAY during", "TOOL read src/a.ts");
      fs.failAppends = undefined;
      child.printOut("SAY after", "FINAL done");
      child.end({ exitCode: 0 });
    });
    assert.equal(result.ok, true);
    assert.equal(result.finalMessage, "done");
    assert.deepEqual(result.failure, { class: "none" });
    assert.equal(log.names().filter((name) => name === "agent.transcript-failed").length, 1);
    const text = fs.files.get(TRANSCRIPT) ?? "";
    assert.match(text, /say +before\n\n\S+ # lines missing here [^\n]*: 2\n\S+ say +after\n/u);
    assert.match(text, /# end ok=true .*\n$/u);
    assert.doesNotMatch(text, /during/u);
  });

  it("names the job, the free space and, for a silent run, its processes in the log", async () => {
    const { fs, run } = setup();
    const processes = [
      { name: "node", cpuMs: 1_200, depth: 0 },
      { name: "npm test", cpuMs: null, depth: 1 },
    ];
    await run(
      (child) => {
        child.printOut("SAY hello");
        child.end({ exitCode: null, idleKilled: true, killReason: "idle", processes });
      },
      { ...request(), jobId: "41" },
    );
    const text = fs.files.get(TRANSCRIPT) ?? "";
    assert.match(
      text,
      /^\S+ # hail transcript run=\S+ job=41 .*disk_free=3\.0GiB mem_free=512\.0MiB\n/u,
    );
    assert.match(text, / process {5}node cpu=1\.2s\n\S+ process {7}npm test cpu=unknown\n/u);
    assert.match(
      text,
      /# end ok=false .*ended=silent .*disk_free=3\.0GiB mem_free=512\.0MiB.*\n$/u,
    );
  });

  it("runs and logs as usual where the free space cannot be read", async () => {
    const { fs, run } = setup({ freeSpace: () => Promise.reject(new Error("no statfs")) });
    const result = await run((child) => {
      child.printOut("FINAL done");
      child.end();
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(fs.files.get(TRANSCRIPT) ?? "", /_free=/u);
  });

  it("logs refused variable names, never values", async () => {
    const { log, run } = setup();
    const runner = lineRunner({ plan: { env: { inherit: ["GH_TOKEN"], set: {}, strip: [] } } });
    await run((child) => child.end(), request(), runner);
    const refused = log.events.find((entry) => entry.name === "agent.env-refused");
    assert.deepEqual(refused?.fields["names"], ["GH_TOKEN"]);
    assert.ok(!JSON.stringify(log.events).includes("host-credential"));
  });
});

describe("agent executor (in-process runners)", () => {
  const base = {
    family: "in-process",
    id: "widget-api",
    profiles: { "read-only": "prompt-only" },
    authModes: ["api-key"],
    defaults: {},
    local: true,
    classify: (error: unknown) =>
      error instanceof Error && error.message === "429"
        ? { class: "usage-exhausted" as const }
        : { class: "none" as const },
  } satisfies Omit<InProcessRunner, "run">;

  it("returns the answer with reported usage, and gates secrets by name", async () => {
    const { executor, fs, ledger } = setup();
    const seen: (string | undefined)[] = [];
    const runner: InProcessRunner = {
      ...base,
      run: (_request, context) => {
        seen.push(context.secret("WIDGET_API_KEY"), context.secret("GH_TOKEN"));
        context.emit({ kind: "text", text: "thinking aloud" });
        return Promise.resolve({
          finalMessage: "the answer",
          usage: { inputTokens: 30, outputTokens: 4 },
          model: "widget-small",
        });
      },
    };
    const result = await executor.run(runner, request());
    assert.equal(result.ok, true);
    assert.equal(result.finalMessage, "the answer");
    assert.equal(result.model, "widget-small");
    assert.deepEqual(result.usage, { inputTokens: 30, outputTokens: 4, estimated: false });
    assert.deepEqual(seen, ["widget-key-value", undefined]);
    assert.deepEqual(
      ledger.journal,
      ["register:res-1"],
      "only the log: no process, no process row",
    );
    assert.match(fs.files.get(TRANSCRIPT) ?? "", /say {9}thinking aloud/u);
  });

  it("says when the answer was given without the task, and only then", async () => {
    for (const mark of [{ answeredApart: true as const }, {}]) {
      const { executor } = setup();
      const run = () => Promise.resolve({ finalMessage: "the answer", ...mark });
      const result = await executor.run({ ...base, run }, request());
      assert.equal(result.answeredApart, mark.answeredApart);
    }
  });

  it("stops waiting at the wall-clock limit even if the runner ignores the signal", async () => {
    const { executor, clock, preserved } = setup();
    const runner: InProcessRunner = { ...base, run: () => new Promise(() => undefined) };
    const pending = executor.run(runner, request({ timeoutMs: 5_000 }));
    // The run-row check comes first; let the run reach the runner before time passes.
    await new Promise((resolve) => setImmediate(resolve));
    clock.advance(5_000);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.failure.class, "failed");
    assert.equal(preserved[0]?.reason, "timeout");
    assert.equal(clock.pendingTimers, 0);
  });

  it("classifies a provider error and treats an empty answer as a failure", async () => {
    const { executor } = setup();
    const failing: InProcessRunner = { ...base, run: () => Promise.reject(new Error("429")) };
    assert.equal((await executor.run(failing, request())).failure.class, "usage-exhausted");

    const other: InProcessRunner = { ...base, run: () => Promise.reject(new Error("boom")) };
    assert.deepEqual((await executor.run(other, request())).failure, {
      class: "failed",
      detail: "boom",
    });

    const empty: InProcessRunner = { ...base, run: () => Promise.resolve({ finalMessage: " " }) };
    const result = await executor.run(empty, request());
    assert.equal(result.ok, false);
    assert.equal(result.usage.estimated, true);
  });

  it("aborts with the caller's signal", async () => {
    const { executor } = setup();
    const controller = new AbortController();
    const runner: InProcessRunner = {
      ...base,
      run: (_request, context) =>
        new Promise((_, reject) => {
          context.signal.addEventListener("abort", () => reject(new Error("stopped")));
          controller.abort();
        }),
    };
    const result = await executor.run(runner, request({ signal: controller.signal }));
    assert.equal(result.failure.detail, "the run was aborted");
  });
});
