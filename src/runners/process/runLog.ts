import { createHash } from "node:crypto";
import path from "node:path";

import type { Logger, UsageAmount } from "../../core/types.js";
import { formatBytes } from "../../util/diskSpace.js";
import type { Runner } from "../types.js";
import type { ExecutorDeps, HostRunRequest, RunEnding } from "./executorTypes.js";
import { isInsideDir } from "./strays.js";
import { Transcript } from "./transcript.js";

/** The most of a final answer the log keeps, in characters. Far above any real answer. */
const ANSWER_LIMIT = 256 * 1024;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why a transcript path is unacceptable, or null when it is fine. Pure.
 *
 * Invariant: the host never writes a transcript where the agent can write.
 * A transcript inside the run's scratch directory or its checkout could be
 * swapped for a link by the agent and redirect the host's appends, so no log
 * is written to such a path. With a configured transcript root the path must
 * also be inside that root.
 */
export function transcriptPathProblem(
  transcriptPath: string,
  request: Pick<HostRunRequest, "scratchDir" | "cwd">,
  transcriptRoot: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (isInsideDir(request.scratchDir, transcriptPath, platform)) {
    return "the transcript path is inside the agent's scratch directory";
  }
  if (isInsideDir(request.cwd, transcriptPath, platform)) {
    return "the transcript path is inside the agent's working directory";
  }
  if (transcriptRoot !== undefined) {
    if (
      !isInsideDir(transcriptRoot, transcriptPath, platform) ||
      isInsideDir(transcriptPath, transcriptRoot, platform)
    ) {
      return "the transcript path is outside the transcript root";
    }
    if (
      isInsideDir(request.scratchDir, transcriptRoot, platform) ||
      isInsideDir(request.cwd, transcriptRoot, platform)
    ) {
      return "the transcript root is inside a directory the agent can write";
    }
  }
  return null;
}

/** The facts the first line of a run's log states. The prompt itself is never written, only its hash. */
function headerOf(runner: Runner, request: HostRunRequest): Record<string, string | null> {
  return {
    run: request.runId,
    job: request.jobId ?? null,
    thread: request.threadKey,
    runner: runner.id,
    family: runner.family,
    role: request.role,
    profile: request.profile,
    model: request.model ?? runner.defaults.model ?? null,
    effort: request.effort ?? runner.defaults.effort ?? null,
    head: request.headSha ?? null,
    brief: createHash("sha256").update(request.prompt, "utf8").digest("hex").slice(0, 16),
    workspace: request.cwd,
  };
}

/** What is free on the host, as facts for a log line. What cannot be read is left out. */
async function freeFacts(deps: Pick<ExecutorDeps, "freeSpace">): Promise<Record<string, string>> {
  const { disk, memory } = await deps.freeSpace().catch(() => ({ disk: null, memory: null }));
  const text = (bytes: number): string => formatBytes(bytes).replace(" ", "");
  return {
    ...(disk === null ? {} : { disk_free: text(disk) }),
    ...(memory === null ? {} : { mem_free: text(memory) }),
  };
}

/**
 * Opens the log of one run, or returns null when there is none to write.
 *
 * Invariants:
 * - The file is in the resource ledger before it exists. The row is not
 *   released when the run ends: the log outlives its run on purpose, and the
 *   janitor releases the row when `cleanup.transcripts` says so.
 * - A log that cannot be registered or written never stops or fails the run.
 *   Exactly one `agent.transcript-failed` says why there is none.
 */
export async function openRunLog(
  deps: ExecutorDeps,
  runner: Runner,
  request: HostRunRequest,
  log: Logger,
): Promise<Transcript | null> {
  const file = request.transcriptPath;
  if (file === undefined) return null;
  let failed = false;
  const fail = (error: string): null => {
    if (!failed) log.event("agent.transcript-failed", { error });
    failed = true;
    return null;
  };
  const platform = deps.platform ?? process.platform;
  const problem = transcriptPathProblem(file, request, deps.transcriptRoot, platform);
  if (problem !== null) return fail(problem);
  try {
    await deps.ledger.register({
      kind: "transcript",
      locator: path.resolve(file),
      host: deps.hostName,
      owner: { kind: "run", id: request.runId },
    });
  } catch (error) {
    return fail(`the log could not be registered: ${describe(error)}`);
  }
  const root = deps.transcriptRoot ?? path.dirname(file);
  if (deps.runAs !== undefined && deps.transcriptRoot !== undefined) {
    deps.fs.mkdir(deps.transcriptRoot);
    deps.fs.seal?.(deps.transcriptRoot);
  }
  const append = (text: string): void => {
    try {
      deps.fs.appendFile(file, text, root);
    } catch (error) {
      fail(describe(error));
      throw error;
    }
  };
  return new Transcript({
    sink: { append },
    now: () => deps.clock.now(),
    header: { ...headerOf(runner, request), ...(await freeFacts(deps)) },
    maxBytes: deps.transcriptMaxBytes,
    scrub: deps.scrub,
  });
}

/** Why a run ended, in the words a person looks for. Pure. */
export function endedBecause(
  ending: Pick<RunEnding, "interrupted" | "postFinalKilled" | "failure">,
): string {
  if (ending.interrupted === "timeout") return "time-limit";
  if (ending.interrupted === "idle") return "silent";
  if (ending.interrupted === "aborted") return "stopped";
  if (ending.interrupted === "loop") return "loop";
  if (ending.postFinalKilled) return "silent-after-answer";
  return ending.failure.class === "launch" ? "not-started" : "exited";
}

/**
 * Writes the answer, the processes of a run that was ended for its silence, and
 * the closing line: why the run ended, how, how long it took and what it used.
 */
export async function closeRunLog(
  deps: Pick<ExecutorDeps, "freeSpace">,
  transcript: Transcript,
  ending: RunEnding,
  usage: UsageAmount,
): Promise<void> {
  if (ending.finalMessage !== "") transcript.line("answer", ending.finalMessage, ANSWER_LIMIT);
  for (const { name, cpuMs, depth } of ending.processes ?? []) {
    const cpu = cpuMs === null ? "unknown" : `${(cpuMs / 1000).toFixed(1)}s`;
    transcript.line("process", `${"  ".repeat(depth)}${name} cpu=${cpu}`);
  }
  const { inputTokens, outputTokens, cachedInputTokens, estimated } = usage;
  const free = Object.entries(await freeFacts(deps)).map(([name, value]) => ` ${name}=${value}`);
  transcript.close(
    `ok=${String(ending.ok)} failure=${ending.failure.class} exit=${String(ending.exitCode)} ` +
      `ended=${endedBecause(ending)} duration_ms=${String(ending.durationMs)} ` +
      `in=${String(inputTokens)} out=${String(outputTokens)}` +
      (cachedInputTokens === undefined ? "" : ` cached=${String(cachedInputTokens)}`) +
      (estimated ? " tokens=estimated" : "") +
      free.join("") +
      (ending.failure.detail === undefined ? "" : ` detail=${ending.failure.detail}`),
  );
}
