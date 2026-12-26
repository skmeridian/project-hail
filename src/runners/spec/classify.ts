/**
 * Classifies a run that was not ok, from a spec's ordered failure rules.
 * The class drives policy: `usage-exhausted`, `auth` and `outdated` open a
 * breaker, `capacity` is retried, and everything else is an ordinary failed
 * run. A rule that does not clearly match never upgrades a failure: the
 * default is `failed`, because pausing a healthy runner on a guess is worse
 * than retrying once.
 *
 * Output is untrusted and can echo the prompt, so by default rules look at
 * stderr and, for JSON streams, at the CLI's own error events: never at
 * stdout, which is the model's prose. A rule may name `stdout` explicitly.
 * Only the tail of each stream is scanned, which bounds the cost of any
 * pattern.
 *
 * A run the host killed (wall-clock timeout, silence) never yields a class
 * that opens a breaker, whatever its output says: the kill is the host's
 * own doing, and the text a half-finished run left behind is no evidence
 * that the account is exhausted, signed out or outdated.
 */
import type { ExitInfo, FailureClass, FailureVerdict } from "../types.js";
import { newParseState, parseJsonLine } from "./parser.js";
import type { AdapterSpec, FailureRule } from "./schema.js";

/** How much of the end of each stream is scanned. Failure messages are printed last. */
export const CLASSIFY_TAIL_CHARS = 64 * 1024;
const DETAIL_CHARS = 160;

/** Classes that open a breaker and pause a runner. Only a process that exited by itself can earn one. */
const BREAKER_CLASSES: ReadonlySet<FailureClass> = new Set(["usage-exhausted", "auth", "outdated"]);

function tail(text: string): string {
  return text.length > CLASSIFY_TAIL_CHARS ? text.slice(-CLASSIFY_TAIL_CHARS) : text;
}

function errorText(spec: AdapterSpec, stdout: string): string {
  if (spec.output.format !== "jsonl") return "";
  const state = newParseState();
  for (const line of stdout.split(/\r?\n/u)) parseJsonLine(spec, line, state);
  return state.errors.join("\n");
}

function resetTime(rule: FailureRule, text: string): Date | undefined {
  if (rule.reset === undefined) return undefined;
  const captured = new RegExp(rule.reset.pattern, "imu").exec(text)?.[1];
  if (captured === undefined) return undefined;
  let ms: number;
  if (rule.reset.as === "iso") ms = Date.parse(captured);
  else ms = Number(captured) * (rule.reset.as === "epoch-seconds" ? 1000 : 1);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined;
}

/**
 * Classifies one failed run. Pure. Call it only for a run that was not ok:
 * a successful review may well quote the very words a rule looks for.
 */
export function classifyExit(spec: AdapterSpec, exit: ExitInfo): FailureVerdict {
  const selfExited = !exit.timedOut && !exit.idleKilled && !exit.postFinalKilled;
  const stdout = tail(exit.stdout);
  const texts = { stderr: tail(exit.stderr), stdout, errors: errorText(spec, stdout) };
  const defaults = spec.output.format === "jsonl" ? ["stderr", "errors"] : ["stderr"];

  for (const rule of spec.failures) {
    if (rule.self_exited_only && !selfExited) continue;
    if (rule.exit_codes !== undefined) {
      if (exit.exitCode === null || !rule.exit_codes.includes(exit.exitCode)) continue;
    }
    for (const stream of rule.streams ?? (defaults as ("stderr" | "stdout" | "errors")[])) {
      const text = texts[stream];
      const match = new RegExp(rule.pattern, "imu").exec(text);
      if (match === null) continue;
      if (rule.unless !== undefined && new RegExp(rule.unless, "imu").test(text)) continue;
      let failure: FailureClass | undefined = rule.class;
      if (rule.by_capture !== undefined) {
        const key = match[1] ?? "";
        failure = Object.hasOwn(rule.by_capture, key) ? rule.by_capture[key] : undefined;
      }
      if (failure === undefined) continue;
      if (!selfExited && BREAKER_CLASSES.has(failure)) continue;
      const resetAt = resetTime(rule, text);
      return {
        class: failure,
        detail: rule.detail ?? match[0].replace(/\s+/gu, " ").trim().slice(0, DETAIL_CHARS),
        ...(rule.detail === undefined ? {} : { advice: rule.detail }),
        ...(resetAt === undefined ? {} : { resetAt }),
      };
    }
  }
  return { class: "failed" };
}
