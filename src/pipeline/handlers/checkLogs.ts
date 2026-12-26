/**
 * Reads what the failing checks printed, for the fixer's prompt.
 */
import type { Clock, Logger } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";
import { readFailureLog } from "../checks/failureText.js";
import type { FailureLog } from "../checks/failureText.js";
import type { CheckLogSettings, FailingCheck } from "./fixPorts.js";

/** The longest all logs of one fix round may take to read. */
export const CHECK_LOG_TIMEOUT_MS = 30_000;
/** Log text read per run. More than is handed on, because the first error is often far from the end. */
const RAW_BYTES = 256 * 1024;
/** What the prompt says in place of a log. */
export const LOG_NOT_AVAILABLE = "log not available";

/** What {@link readCheckLogs} reads with. */
export interface CheckLogInput {
  readonly host: CodeHost;
  readonly repo: RepoRef;
  readonly clock: Clock;
  readonly log: Pick<Logger, "event">;
  /** The job's own signal. */
  readonly signal: AbortSignal;
  readonly checks: readonly FailingCheck[];
  readonly settings: CheckLogSettings;
  /** The room for all logs together, in bytes. */
  readonly maxBytes: number;
}

/**
 * The output of the failing checks as one text; empty when there is no check.
 *
 * Invariants:
 * - A log that cannot be read (the code host has no such call, the token may
 *   not, the log expired, the time is up) never fails the job: the text says
 *   that it is not available, and an event says why. Only the end of the job
 *   itself is passed on.
 * - Every log is redacted (`readFailureLog`) before it is returned, so no
 *   raw log text reaches a prompt, a transcript, an event or the store.
 * - All logs share one time limit and `maxBytes`.
 * - The result is untrusted text, whoever opened the pull request: whatever
 *   runs in a check can print anything. It belongs in a data block.
 */
export async function readCheckLogs(input: CheckLogInput): Promise<string> {
  const outputs = await readCheckOutputs(input);
  return input.checks
    .map((check, index) => {
      const text = outputs[index]?.text ?? null;
      return text === null
        ? `${titleOf(check)} ${LOG_NOT_AVAILABLE}`
        : `${titleOf(check)}\n${text}`;
    })
    .join("\n\n");
}

function titleOf(check: FailingCheck): string {
  return `Output of check "${check.name}":`;
}

/**
 * The output of each failing check, in the order given; null where it is not
 * available. The invariants of {@link readCheckLogs} hold for each of them.
 */
export async function readCheckOutputs(
  input: CheckLogInput,
): Promise<readonly (FailureLog | null)[]> {
  const { host, repo, checks, log } = input;
  if (checks.length === 0) return [];
  const late = new AbortController();
  const signal = AbortSignal.any([input.signal, late.signal]);
  // An adapter may ignore the signal, so the wait itself ends with it.
  const given = new Promise<never>((_resolve, reject) => {
    const stop = (): void => {
      reject(new Error("the read was given up"));
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  given.catch(() => undefined);
  const timer = input.clock.setTimer(() => {
    late.abort();
  }, CHECK_LOG_TIMEOUT_MS);

  const share = Math.floor(input.maxBytes / checks.length);
  const runs = new Map<string, string | null>();
  const outputs: (FailureLog | null)[] = [];
  try {
    for (const check of checks) {
      const id = check.pipelineId;
      if (id !== undefined && !runs.has(id)) {
        let raw: string | null = null;
        let why = "empty";
        try {
          if (host.ci === undefined) why = "not-supported";
          else {
            raw = await Promise.race([host.ci.failedLog(repo, id, RAW_BYTES, signal), given]);
          }
        } catch (error) {
          input.signal.throwIfAborted();
          why = late.signal.aborted ? "timeout" : isHostError(error) ? error.kind : "failed";
        }
        if (raw === null || raw === "") log.event("fix.check-log-unavailable", { reason: why });
        runs.set(id, raw);
      }
      const raw = id === undefined ? null : (runs.get(id) ?? null);
      const room = share - Buffer.byteLength(titleOf(check)) - 4;
      outputs.push(
        raw === null || room <= 0
          ? null
          : readFailureLog(raw, {
              check: check.name,
              maxBytes: room,
              locate: input.settings.locateSecrets,
            }),
      );
    }
  } finally {
    timer.cancel();
  }
  return outputs;
}
