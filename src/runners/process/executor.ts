import type { PreservedWork } from "../../core/types.js";
import type { AgentExecutor, RunResult, Runner } from "../types.js";
import { runCli } from "./cliRun.js";
import type { ExecutorDeps, HostRunRequest, RunEnding } from "./executorTypes.js";
import { runInProcess } from "./inProcessRun.js";
import { RunObserver } from "./runObserver.js";
import { Transcript } from "./transcript.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
      const transcriptPath = request.transcriptPath;
      const transcript =
        transcriptPath === undefined
          ? null
          : new Transcript({
              sink: { append: (text) => deps.fs.appendFile(transcriptPath, text) },
              now: () => deps.clock.now(),
              header: {
                run: request.runId,
                thread: request.threadKey,
                runner: runner.id,
                family: runner.family,
                role: request.role,
                profile: request.profile,
                model: request.model ?? runner.defaults.model,
                effort: request.effort ?? runner.defaults.effort,
              },
              ...(deps.limits?.transcriptMaxBytes === undefined
                ? {}
                : { maxBytes: deps.limits.transcriptMaxBytes }),
            });
      log.event("agent.start", { profile: request.profile, family: runner.family });

      let ending: RunEnding;
      let observer: RunObserver;
      let reportedModel: string | undefined;
      try {
        if (runner.family === "cli") {
          ({ ending, observer } = await runCli(deps, runner, request, transcript));
        } else {
          const outcome = await runInProcess(deps, runner, request, transcript);
          ({ ending, observer } = outcome);
          reportedModel = outcome.model;
        }
      } catch (error) {
        observer = new RunObserver({ transcript: null });
        ending = {
          ok: false,
          failure: {
            class: "launch",
            detail: `the host could not start the run: ${describe(error)}`,
          },
          exitCode: null,
          finalMessage: "",
          durationMs: 0,
          timedOut: false,
          idleKilled: false,
          postFinalKilled: false,
        };
      }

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

      const usage = observer.usage(request.prompt.length, ending.finalMessage.length);
      const model =
        observer.model ?? reportedModel ?? request.model ?? runner.defaults.model ?? null;
      transcript?.close(
        `ok=${String(ending.ok)} failure=${ending.failure.class} exit=${String(ending.exitCode)} ` +
          `duration_ms=${String(ending.durationMs)}`,
      );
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
        ...(transcriptPath === undefined ? {} : { transcriptPath }),
        timedOut: ending.timedOut,
        idleKilled: ending.idleKilled,
        postFinalKilled: ending.postFinalKilled,
        usage,
        ...(preservedWork === undefined ? {} : { preservedWork }),
        ...(ending.resultPath === undefined ? {} : { resultPath: ending.resultPath }),
        ...(request.headSha === undefined ? {} : { headSha: request.headSha }),
        ...(ending.finalMessageTruncated === true ? { finalMessageTruncated: true } : {}),
      };
    },
  };
}
