import type {
  FailureVerdict,
  InProcessContext,
  InProcessResult,
  InProcessRunner,
} from "../types.js";
import type { ExecutorDeps, HostRunRequest, InterruptReason, RunEnding } from "./executorTypes.js";
import { RunObserver } from "./runObserver.js";
import type { Transcript } from "./transcript.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const CUT_DETAIL: Record<"timeout" | "aborted" | "loop", string> = {
  timeout: "the run reached its wall-clock limit",
  aborted: "the run was aborted",
  loop: "the run was stopped for looping",
};

/**
 * Runs an in-process runner once, with the same supervision a CLI gets:
 * wall-clock limit, abort, loop guard, transcript and usage.
 *
 * Invariants: the runner reads only the environment variables its auth
 * settings name (and none of an API key in `subscription` mode); a runner
 * that ignores the abort signal cannot hold the job past its limit, because
 * the host stops waiting; and, as for a CLI, the runner's own classifier is
 * asked only about an error the provider returned, never about a run the
 * host cut short.
 */
export async function runInProcess(
  deps: ExecutorDeps,
  runner: InProcessRunner,
  request: HostRunRequest,
  transcript: Transcript | null,
  onStarted: (pid: number | undefined) => void = () => undefined,
): Promise<{ ending: RunEnding; observer: RunObserver; model?: string }> {
  const startedAt = deps.clock.now().getTime();
  const controller = new AbortController();
  let cut: "timeout" | "aborted" | "loop" | undefined;
  const stop = (why: "timeout" | "aborted" | "loop"): void => {
    cut ??= why;
    controller.abort();
  };

  const observer = new RunObserver({
    transcript,
    loop: { ...deps.limits?.loop, ...request.loop },
    ...(request.onActivity === undefined ? {} : { onActivity: request.onActivity }),
    ...(request.onEvent === undefined ? {} : { onEvent: request.onEvent }),
    onLoop: () => stop("loop"),
  });
  observer.silenceIsProof = true;

  const readable = new Set(request.auth.passthroughEnv ?? []);
  if (request.auth.mode === "api-key")
    for (const name of request.auth.apiKeyEnv ?? []) readable.add(name);
  const modelClient = deps.modelClientFor?.(runner, request);
  const context: InProcessContext = {
    emit: (event) => observer.handle([event]),
    signal: controller.signal,
    fetch: deps.fetch ?? globalThis.fetch,
    secret: (name) => (readable.has(name) ? deps.hostEnv[name] : undefined),
    ...(modelClient === undefined ? {} : { model: modelClient }),
  };

  const onAbort = (): void => stop("aborted");
  const timer = deps.clock.setTimer(() => stop("timeout"), request.timeoutMs);
  let result: InProcessResult | undefined;
  let thrown: { error: unknown } | undefined;
  try {
    if (request.signal?.aborted === true) stop("aborted");
    else request.signal?.addEventListener("abort", onAbort, { once: true });
    const cutShort = new Promise<never>((_, reject) => {
      const fail = (): void => reject(new Error("cut short"));
      if (controller.signal.aborted) fail();
      else controller.signal.addEventListener("abort", fail, { once: true });
    });
    if (cut === undefined) onStarted(undefined);
    const running = cut === undefined ? runner.run(request, context) : cutShort;
    // The loser of the race may still reject later; that must not become an unhandled rejection.
    running.catch(() => undefined);
    cutShort.catch(() => undefined);
    result = await Promise.race([running, cutShort]);
  } catch (error) {
    thrown = { error };
  } finally {
    timer.cancel();
    request.signal?.removeEventListener("abort", onAbort);
    observer.settle();
  }

  const durationMs = deps.clock.now().getTime() - startedAt;
  const ending = (
    ok: boolean,
    failure: FailureVerdict,
    finalMessage: string,
    interrupted?: InterruptReason,
  ): RunEnding => ({
    ok,
    failure,
    exitCode: null,
    finalMessage,
    durationMs,
    timedOut: cut === "timeout",
    idleKilled: false,
    postFinalKilled: false,
    ...(interrupted === undefined ? {} : { interrupted }),
  });

  if (cut !== undefined) {
    const detail = cut === "loop" ? (observer.loopReason ?? CUT_DETAIL.loop) : CUT_DETAIL[cut];
    return { ending: ending(false, { class: "failed", detail }, "", cut), observer };
  }
  if (thrown !== undefined) {
    let verdict: FailureVerdict;
    try {
      verdict = runner.classify(thrown.error);
    } catch (error) {
      verdict = {
        class: "failed",
        detail: `the runner could not classify its error: ${describe(error)}`,
      };
    }
    if (verdict.class === "none") {
      verdict = { class: "failed", detail: verdict.detail ?? describe(thrown.error) };
    }
    const interrupted = verdict.class === "usage-exhausted" ? "usage-exhausted" : undefined;
    return { ending: ending(false, verdict, "", interrupted), observer };
  }

  const answer = result?.finalMessage ?? "";
  if (result?.usage !== undefined) observer.addReport(result.usage);
  const model = result?.model;
  if (answer.trim() === "") {
    const failure: FailureVerdict = { class: "failed", detail: "the model gave no final answer" };
    return {
      ending: ending(false, failure, ""),
      observer,
      ...(model === undefined ? {} : { model }),
    };
  }
  return {
    ending: {
      ...ending(true, { class: "none" }, answer),
      ...(result?.answeredApart === true ? { answeredApart: true } : {}),
    },
    observer,
    ...(model === undefined ? {} : { model }),
  };
}
