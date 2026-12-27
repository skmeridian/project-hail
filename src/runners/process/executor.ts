import type { PreservedWork } from "../../core/types.js";
import type { AgentExecutor, FailureClass, RunResult, Runner } from "../types.js";
import { runCli } from "./cliRun.js";
import type { ExecutorDeps, HostRunRequest, RunEnding } from "./executorTypes.js";
import { runInProcess } from "./inProcessRun.js";
import { closeRunLog, endedBecause, openRunLog } from "./runLog.js";
import { RunProgress } from "./runProgress.js";
import { RunObserver } from "./runObserver.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The shape of a result-block nonce: the same rule the result protocol applies. */
const RESULT_NONCE = /^[A-Za-z0-9_-]{16,64}$/u;

/** Failures that can come before the model does anything. */
const REFUSALS: readonly FailureClass[] = ["usage-exhausted", "capacity", "auth", "outdated"];

/**
 * Whether it is certain that the model never started. An ordinary failure
 * proves nothing, and neither does a run the host ended: its last request
 * may have been under way.
 */
function neverStarted(
  { ok, failure, timedOut, idleKilled, interrupted }: RunEnding,
  observer: Pick<RunObserver, "provesNoOutput">,
): boolean {
  if (ok) return false;
  if (failure.class === "launch") return true;
  if (timedOut || idleKilled) return false;
  if (interrupted !== undefined && interrupted !== "usage-exhausted") return false;
  return (
    failure.replyLost !== true && REFUSALS.includes(failure.class) && observer.provesNoOutput()
  );
}

/**
 * Builds the {@link AgentExecutor}: the single entry point for running an
 * agent, whichever family the runner belongs to.
 *
 * Invariants:
 * - It never throws for a failed run. A host-side failure before the agent
 *   could start (the ledger was unreachable) comes back as a `launch`
 *   failure, which is transient.
 * - `ok` says the agent reached its final answer and nothing about the
 *   answer's content. No verdict is inferred here.
 * - When a run is cut short (timeout, idle, abort, loop) or its provider's
 *   allowance ran out, the preserved-work hook is called after the process
 *   tree is gone, so paid work can be captured. A hook failure is logged and
 *   never changes the run's result.
 * - A log that cannot be written never stops the run; one event says so.
 * - Usage is always present, and marked `estimated` when it is an estimate.
 */
export function createAgentExecutor(deps: ExecutorDeps): AgentExecutor {
  return {
    run: async (runner: Runner, request: HostRunRequest): Promise<RunResult> => {
      const log = deps.log.child({
        run: request.runId,
        thread_key: request.threadKey,
        runner: runner.id,
        role: request.role,
      });
      const transcript = await openRunLog(deps, runner, request, log);
      log.event("agent.start", { profile: request.profile, family: runner.family });

      const notStarted = (detail: string): RunEnding => ({
        ok: false,
        failure: { class: "launch", detail },
        exitCode: null,
        finalMessage: "",
        durationMs: 0,
        timedOut: false,
        idleKilled: false,
        postFinalKilled: false,
      });
      const rowFailed = (step: string, error: unknown): void =>
        log.event("agent.run-row-failed", { step, error: describe(error) });

      // The run's row must be live BEFORE anything is started: a process without a row is one
      // nobody can account for. A check that errors counts as "no row".
      let rowLive = false;
      try {
        rowLive = await deps.runs.touch(request.runId);
      } catch (error) {
        rowFailed("check", error);
      }

      const progress = new RunProgress(deps.clock, (made) => {
        deps.runs
          .touch(request.runId, made)
          .catch((error: unknown) => rowFailed("heartbeat", error));
      });
      let processLeft = false;
      const supervised: HostRunRequest = {
        ...request,
        onActivity: () => {
          progress.sign();
          request.onActivity?.();
        },
        onProcessLeft: () => {
          processLeft = true;
          request.onProcessLeft?.();
        },
        onEvent: (event) => progress.event(event),
        openCallSince: () => progress.openSince,
      };

      let ending: RunEnding;
      let observer: RunObserver = new RunObserver({ transcript: null });
      let reportedModel: string | undefined;
      let started = false;
      const onStarted = (pid: number | undefined): void => {
        started = true;
        deps.runs
          .touch(request.runId, {
            state: "running",
            ...(pid === undefined ? {} : { pid }),
            ...(request.idleTimeoutMs === undefined ? {} : { idleLimitMs: request.idleTimeoutMs }),
          })
          .catch((error: unknown) => rowFailed("started", error));
      };
      if (!RESULT_NONCE.test(request.resultNonce ?? "")) {
        ending = notStarted("the request carries no valid result nonce; nothing was started");
      } else if (!rowLive) {
        ending = notStarted("the run has no live agent-run row; nothing was started");
      } else {
        try {
          if (runner.family === "cli") {
            ({ ending, observer } = await runCli(deps, runner, supervised, transcript, onStarted));
          } else {
            const outcome = await runInProcess(deps, runner, supervised, transcript, onStarted);
            ({ ending, observer } = outcome);
            reportedModel = outcome.model;
          }
        } catch (error) {
          ending = {
            ...notStarted(`the host failed while running the agent: ${describe(error)}`),
            // The tracked spawn has ended whatever was started, and it may have left paid work
            // behind. A process it could not end may still write there, so nothing is taken over.
            ...(started && !processLeft ? { interrupted: "aborted" as const } : {}),
            ...(processLeft ? { processLeft: true as const } : {}),
          };
        }
      }

      progress.stop();

      let preservedWork: PreservedWork | undefined;
      if (ending.interrupted !== undefined && deps.preserveWork !== undefined) {
        try {
          preservedWork = await deps.preserveWork({
            request,
            runner: runner.id,
            reason: ending.interrupted,
          });
          if (preservedWork !== undefined) {
            log.event("agent.work-preserved", {
              reason: ending.interrupted,
              preserved: preservedWork.id,
              bytes: preservedWork.bytes,
            });
          }
        } catch (error) {
          log.event("agent.preserve-failed", {
            reason: ending.interrupted,
            error: describe(error),
          });
        }
      }

      if (rowLive) {
        const killed = ending.interrupted !== undefined && ending.interrupted !== "usage-exhausted";
        try {
          await deps.runs.finish(request.runId, {
            state: killed ? "killed" : "exited",
            exitCode: ending.exitCode,
            failure: ending.failure.class === "none" ? null : ending.failure.class,
            ended: endedBecause(ending),
          });
        } catch (error) {
          rowFailed("finish", error);
        }
      }

      const usage = observer.usage(request.prompt.length, ending.finalMessage.length);
      const model =
        observer.model ?? reportedModel ?? request.model ?? runner.defaults.model ?? null;
      if (transcript !== null) await closeRunLog(deps, transcript, ending, usage);
      log.event("agent.done", {
        ok: ending.ok,
        failure: ending.failure.class,
        detail: ending.failure.detail,
        exit_code: ending.exitCode,
        duration_ms: ending.durationMs,
        timed_out: ending.timedOut,
        idle_killed: ending.idleKilled,
        post_final_killed: ending.postFinalKilled,
        interrupted: ending.interrupted,
        model,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        usage_estimated: usage.estimated,
      });

      return {
        runId: request.runId,
        runner: runner.id,
        role: request.role,
        profile: request.profile,
        model,
        ok: ending.ok,
        failure: ending.failure,
        exitCode: ending.exitCode,
        finalMessage: ending.finalMessage,
        durationMs: ending.durationMs,
        ...(transcript === null || request.transcriptPath === undefined
          ? {}
          : { transcriptPath: request.transcriptPath }),
        timedOut: ending.timedOut,
        idleKilled: ending.idleKilled,
        postFinalKilled: ending.postFinalKilled,
        usage,
        ...(ending.processLeft === true ? { processLeft: true } : {}),
        ...(preservedWork === undefined ? {} : { preservedWork }),
        ...(ending.resultPath === undefined ? {} : { resultPath: ending.resultPath }),
        ...(request.headSha === undefined ? {} : { headSha: request.headSha }),
        ...(ending.finalMessageTruncated === true ? { finalMessageTruncated: true } : {}),
        ...(ending.answeredApart === true ? { answeredApart: true } : {}),
        ...(neverStarted(ending, observer) ? { neverStarted: true } : {}),
      };
    },
  };
}
