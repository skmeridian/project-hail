import path from "node:path";

import type {
  AgentEvent,
  AgentRunner,
  ExitInfo,
  FailureVerdict,
  LaunchPlan,
  ProcessExit,
  ProcessHost,
  SpawnSpec,
  StreamParser,
} from "../types.js";
import { BoundedText } from "./boundedText.js";
import { buildChildEnv, jobDirsUnder } from "./envPolicy.js";
import type { AgentGitHooks, GitSafetyFiles } from "./gitSafety.js";
import { prepareGitSafety } from "./gitSafetyRun.js";
import type { ExecutorDeps, HostRunRequest, RunEnding } from "./executorTypes.js";
import { RunObserver } from "./runObserver.js";
import { insideScratch } from "./scratchFs.js";
import { isInsideDir } from "./strays.js";
import { withTrackedProcess } from "./tracked.js";
import type { Transcript } from "./transcript.js";

/** Default name of the result file inside a run's scratch directory. */
export const RESULT_FILE_NAME = "hail-result.txt";
/** The variable that tells the agent where to write its result. */
export const RESULT_FILE_ENV = "HAIL_RESULT_FILE";

const MINUTE_MS = 60_000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What {@link decideCliEnding} looks at. */
export interface CliEndingInput {
  readonly exit: ProcessExit;
  /** The final answer: the result file when the agent wrote one, else what the parser extracted. */
  readonly finalMessage: string;
  readonly finalSeen: boolean;
  readonly finalIsError: boolean;
  readonly loopReason: string | undefined;
  /** Set when a result file was there but was refused (not a regular file, a link, replaced mid-read). */
  readonly resultRefused?: string;
  /** True when the final answer was larger than the limit. */
  readonly finalMessageTruncated?: boolean;
  /** Asks the adapter to classify. Called at most once, and only when the rule below allows it. */
  readonly classify: () => FailureVerdict;
}

/**
 * Decides how a CLI run ended. Pure.
 *
 * Invariants:
 * - `ok` needs a final answer. It is never inferred from an exit code alone,
 *   and a zero exit code without an answer is a failed run.
 * - A run that gave its answer and was then killed for being silent is
 *   complete, not a retry.
 * - A final answer larger than the limit is rejected. It is never cut into
 *   something that might parse as a valid result.
 * - A run whose process could not be ended has failed, whatever it answered,
 *   and does not count as interrupted: its working tree is still being
 *   written to, so the host takes nothing over from it.
 * - The adapter classifies only a run that ended by itself (or was silenced
 *   after its own final signal). A run the host killed is never turned into
 *   `usage-exhausted` or `auth` by text it happened to print, so a kill can
 *   not open a breaker.
 */
export function decideCliEnding(input: CliEndingInput): RunEnding {
  const { exit, finalMessage, finalSeen, finalIsError, loopReason } = input;
  const base = {
    exitCode: exit.exitCode,
    finalMessage,
    durationMs: exit.durationMs,
    timedOut: exit.timedOut,
    idleKilled: exit.idleKilled,
    postFinalKilled: exit.postFinalKilled,
  };
  const failed = (failure: FailureVerdict, interrupted?: RunEnding["interrupted"]): RunEnding => ({
    ...base,
    ok: false,
    failure,
    ...(interrupted === undefined ? {} : { interrupted }),
  });

  if (exit.launchError !== undefined) return failed({ class: "launch", detail: exit.launchError });
  // It may still write, so nothing it left is used: neither an answer nor work to be kept.
  if (exit.killFailed === true) {
    const failure = { class: "failed", detail: "the agent's process could not be ended" } as const;
    return { ...failed(failure), processLeft: true };
  }
  if (loopReason !== undefined) return failed({ class: "failed", detail: loopReason }, "loop");
  if (exit.aborted) return failed({ class: "failed", detail: "the run was aborted" }, "aborted");

  if (input.resultRefused !== undefined) {
    // Never fall back to what was printed: something tampered with the result channel.
    return {
      ...failed({
        class: "failed",
        detail: `the result file was refused: ${input.resultRefused}`,
      }),
      finalMessage: "",
    };
  }

  if (input.finalMessageTruncated === true) {
    return {
      ...failed({ class: "failed", detail: "the final answer is larger than the limit" }),
      finalMessageTruncated: true,
    };
  }

  const hasAnswer = finalMessage.trim() !== "" && !finalIsError;
  // Silence after the answer is a finished run whose process lingered. The wall clock is not
  // silence: a run that reaches it was still going, and is a timeout whatever it had printed.
  const silencedAfterFinal = exit.postFinalKilled || (finalSeen && exit.idleKilled);
  if (
    hasAnswer &&
    (silencedAfterFinal || (exit.exitCode === 0 && !exit.timedOut && !exit.idleKilled))
  ) {
    return { ...base, ok: true, failure: { class: "none" } };
  }
  if (exit.timedOut && !silencedAfterFinal) {
    return failed({ class: "failed", detail: "the run reached its wall-clock limit" }, "timeout");
  }
  if (exit.idleKilled && !silencedAfterFinal) {
    return failed({ class: "failed", detail: "the run produced no output for too long" }, "idle");
  }
  if (silencedAfterFinal && !exit.postFinalKilled) {
    return failed({ class: "failed", detail: "the run ended without a usable final answer" });
  }

  let verdict: FailureVerdict;
  try {
    verdict = input.classify();
  } catch (error) {
    verdict = {
      class: "failed",
      detail: `the adapter could not classify the run: ${describe(error)}`,
    };
  }
  if (verdict.class === "none") {
    const detail =
      verdict.detail ??
      (hasAnswer
        ? `the agent exited with code ${String(exit.exitCode)}`
        : "the agent ended without a final answer");
    verdict = { class: "failed", detail };
  }
  return failed(verdict, verdict.class === "usage-exhausted" ? "usage-exhausted" : undefined);
}

/** A run that failed before anything was started. */
function neverRan(detail: string): RunEnding {
  return {
    ok: false,
    failure: { class: "failed", detail },
    exitCode: null,
    finalMessage: "",
    durationMs: 0,
    timedOut: false,
    idleKilled: false,
    postFinalKilled: false,
  };
}

/**
 * Runs a CLI adapter once: plan, prepare the scratch directory, build the
 * child environment, spawn through the ledger, feed the parser, read the
 * result file, decide the ending.
 *
 * Invariants: the process is registered before it is started and its whole
 * tree is gone before this resolves; the child's home, temporary and cache
 * directories are inside the run's scratch directory; a stale result file is
 * removed first, so a result is only ever this run's own; a plan can touch
 * nothing outside the scratch directory; and nothing is planned or started
 * until the git safety block's preconditions hold (`prepareGitSafety`), whose
 * host-only files are removed again when the run ends.
 */
export async function runCli(
  deps: ExecutorDeps,
  runner: AgentRunner,
  request: HostRunRequest,
  transcript: Transcript | null,
  onStarted: (pid: number | undefined) => void = () => undefined,
): Promise<{ ending: RunEnding; observer: RunObserver }> {
  const platform = deps.platform ?? process.platform;
  const prepared = await prepareGitSafety(deps, request, platform);
  if (!prepared.ok) {
    return {
      ending: {
        ...neverRan(""),
        failure: { class: "launch", detail: `${prepared.problem}; nothing was started` },
      },
      observer: new RunObserver({ transcript }),
    };
  }
  try {
    return await runPrepared(deps, runner, request, transcript, onStarted, prepared.files);
  } finally {
    await prepared.dispose();
  }
}

async function runPrepared(
  deps: ExecutorDeps,
  runner: AgentRunner,
  request: HostRunRequest,
  transcript: Transcript | null,
  onStarted: (pid: number | undefined) => void,
  gitSafety: GitSafetyFiles,
): Promise<{ ending: RunEnding; observer: RunObserver }> {
  const platform = deps.platform ?? process.platform;
  const limits = deps.limits ?? {};
  let kill: () => void = () => undefined;
  let markFinal: () => void = () => undefined;
  const observer = new RunObserver({
    transcript,
    loop: { ...limits.loop, ...request.loop },
    ...(request.onActivity === undefined ? {} : { onActivity: request.onActivity }),
    ...(request.onEvent === undefined ? {} : { onEvent: request.onEvent }),
    onFinal: () => markFinal(),
    onLoop: () => kill(),
  });

  let plan: LaunchPlan;
  let parser: StreamParser;
  try {
    plan = runner.plan(request);
    parser = runner.parser(request, plan);
  } catch (error) {
    return { ending: neverRan(`the adapter could not plan the run: ${describe(error)}`), observer };
  }

  const resultPath = request.resultPath ?? path.join(request.scratchDir, RESULT_FILE_NAME);
  if (
    !isInsideDir(request.scratchDir, resultPath, platform) ||
    isInsideDir(resultPath, request.scratchDir, platform)
  ) {
    return { ending: neverRan("the result file must be inside the scratch directory"), observer };
  }
  const maxFinalBytes = limits.maxFinalMessageBytes ?? 1024 * 1024;
  const dirs = jobDirsUnder(request.scratchDir);
  try {
    for (const dir of [request.scratchDir, dirs.home, dirs.tmp, dirs.cache]) {
      deps.fs.mkdir(dir);
      if (deps.runAs !== undefined) deps.fs.share?.(dir);
    }
    for (const file of plan.files ?? []) {
      const target = insideScratch(request.scratchDir, file.path, platform);
      if (target === null) {
        return {
          ending: neverRan("the plan names a file outside the scratch directory"),
          observer,
        };
      }
      deps.fs.writeFile(target, file.content, request.scratchDir);
    }
    deps.fs.remove(resultPath);
  } catch (error) {
    return {
      ending: neverRan(`the scratch directory could not be prepared: ${describe(error)}`),
      observer,
    };
  }

  // Repository hooks are programs a pull request controls: only a sandboxed profile may run them.
  let agentGitHooks: AgentGitHooks = "off";
  if (runner.agentGitHooks === "repo") {
    if (runner.profiles[request.profile] === "sandboxed") agentGitHooks = "repo";
    else deps.log.event("agent.git-hooks-refused", { run: request.runId, runner: runner.id });
  }
  const childEnv = buildChildEnv({
    plan: plan.env,
    auth: request.auth,
    hostEnv: deps.hostEnv,
    platform,
    dirs,
    hostSet: { [RESULT_FILE_ENV]: resultPath },
    gitSafety,
    agentGitHooks,
    ...(deps.runAs?.home === undefined ? {} : { signInHome: deps.runAs.home }),
    ...(deps.runAs === undefined ? {} : { safeDirectory: request.cwd }),
  });
  if (childEnv.refused.length > 0) {
    // Names only: a refused variable's value is never logged.
    deps.log.event("agent.env-refused", { run: request.runId, names: [...childEnv.refused] });
  }

  const capture = limits.maxCaptureChars ?? 4 * 1024 * 1024;
  const stdout = new BoundedText(capture);
  const stderr = new BoundedText(capture);
  let parserFailed = false;
  const feed = (events: () => AgentEvent[]): void => {
    try {
      observer.handle(events());
    } catch (error) {
      if (parserFailed) return;
      parserFailed = true;
      deps.log.event("agent.parser-error", { run: request.runId, error: describe(error) });
    }
  };

  const spec: SpawnSpec = {
    command: plan.command,
    args: plan.args,
    cwd: request.cwd,
    ownDirs: [request.scratchDir],
    env: childEnv.env,
    ...(plan.stdin === undefined ? {} : { stdin: plan.stdin }),
    limits: {
      wallClockMs: request.timeoutMs,
      ...(request.idleTimeoutMs === undefined ? {} : { idleMs: request.idleTimeoutMs }),
      postFinalMs: limits.postFinalMs ?? 2 * MINUTE_MS,
      maxStdoutBytes: limits.maxStdoutBytes ?? 64 * 1024 * 1024,
      maxStderrBytes: limits.maxStderrBytes ?? 16 * 1024 * 1024,
      maxFinalMessageBytes: maxFinalBytes,
    },
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...(request.onActivity === undefined ? {} : { onWork: request.onActivity }),
    ...(request.openCallSince === undefined ? {} : { openCallSince: request.openCallSince }),
    ...(deps.runAs === undefined ? {} : { runAs: { user: deps.runAs.user } }),
  };
  const expiresAt = new Date(
    deps.clock.now().getTime() + request.timeoutMs + (limits.ledgerSlackMs ?? 60 * MINUTE_MS),
  );

  // Told at the spawn itself, so a failure between the spawn and the first listener still counts
  // as "something ran" (and its work is offered back).
  const announcing: ProcessHost = {
    spawn: (toStart) => {
      const child = deps.host.spawn(toStart);
      if (child.pid !== undefined) onStarted(child.pid);
      return child;
    },
    killTree: (pid) => deps.host.killTree(pid),
    isAlive: (pid) => deps.host.isAlive(pid),
  };

  let processLeft = false;
  try {
    const exit = await withTrackedProcess(
      {
        host: announcing,
        ledger: deps.ledger,
        hostName: deps.hostName,
        log: deps.log,
        ...(deps.inspectProcess === undefined ? {} : { inspect: deps.inspectProcess }),
        onLeft: () => {
          processLeft = true;
          request.onProcessLeft?.();
        },
      },
      spec,
      {
        ...{ owner: { kind: "run", id: request.runId }, expiresAt },
        ...(request.workspaceId === undefined ? {} : { dependsOn: request.workspaceId }),
      },
      (child) => {
        kill = () => void child.kill();
        markFinal = () => child.markFinal();
        child.onStdoutLine((line) => {
          stdout.push(line);
          request.onActivity?.();
          feed(() => parser.onStdout(line));
        });
        child.onStderrLine((line) => {
          stderr.push(line);
          request.onActivity?.();
          feed(() => parser.onStderr(line));
        });
        return child.exited;
      },
    );
    observer.settle();

    const exitInfo: ExitInfo = {
      exitCode: exit.exitCode,
      stdout: stdout.text(),
      stderr: stderr.text(),
      durationMs: exit.durationMs,
      timedOut: exit.timedOut,
      idleKilled: exit.idleKilled,
      postFinalKilled: exit.postFinalKilled,
      readFile: (relative) => {
        const target = insideScratch(request.scratchDir, relative, platform);
        return target === null ? null : deps.fs.readFile(target, capture);
      },
    };
    let printed = "";
    feed(() => {
      const finished = parser.finish(exitInfo);
      printed = finished.finalMessage;
      return finished.events ?? [];
    });
    if (exit.stdoutTruncated)
      transcript?.line("host", "stdout passed its byte limit; the rest was not read");

    // One byte more than the limit is enough to know the answer is too large.
    const read = await deps.fs.readResult(resultPath, {
      root: request.scratchDir,
      maxBytes: maxFinalBytes + 1,
      timeoutMs: limits.resultReadTimeoutMs ?? 10_000,
    });
    if (read.status === "refused") {
      deps.log.event("agent.result-refused", { run: request.runId, reason: read.reason });
    }
    const written = read.status === "read" ? read.text : "";
    const answer = Buffer.from(written.trim() !== "" ? written : printed);
    const tooLarge = answer.byteLength > maxFinalBytes;
    const decided = decideCliEnding({
      exit: processLeft ? { ...exit, killFailed: true } : exit,
      finalMessage: (tooLarge ? answer.subarray(0, maxFinalBytes) : answer).toString("utf8"),
      finalMessageTruncated: tooLarge,
      ...(read.status === "refused" ? { resultRefused: read.reason } : {}),
      finalSeen: observer.finalSeen,
      finalIsError: observer.finalIsError,
      loopReason: observer.loopReason,
      classify: () => runner.classify(exitInfo),
    });
    const { processes } = exit;
    return {
      ending: { ...decided, resultPath, ...(processes === undefined ? {} : { processes }) },
      observer,
    };
  } finally {
    for (const relative of plan.cleanup ?? []) {
      const target = insideScratch(request.scratchDir, relative, platform);
      try {
        if (target !== null) deps.fs.remove(target);
      } catch {
        // The scratch directory is removed with the job; this was only a head start.
      }
    }
  }
}
