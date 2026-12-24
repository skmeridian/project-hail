import type { UsageAmount } from "../../core/types.js";
import type { AgentEvent, UsageReport } from "../types.js";
import { LoopGuard } from "./loopGuard.js";
import type { LoopLimits } from "./loopGuard.js";
import type { Transcript } from "./transcript.js";

/** What a {@link RunObserver} needs. */
export interface RunObserverOptions {
  readonly transcript: Transcript | null;
  readonly loop?: LoopLimits;
  /** Called on every event: a sign of life for the job's activity heartbeat. */
  readonly onActivity?: () => void;
  /** Called once, at the agent's final-answer signal. */
  readonly onFinal?: () => void;
  /** Called once, when the loop guard decides the run is going nowhere. */
  readonly onLoop?: (reason: string) => void;
}

/** Rough tokens for a text when a runner reports none: about four characters each. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/**
 * Follows one run's events, whichever runner family produced them: writes
 * the transcript, feeds the activity heartbeat, collects usage and the model
 * name, notices the final answer and watches for loops.
 *
 * Usage rule: each `usage` event is a running total for the fields it
 * carries, so the latest value of a field wins. Nothing is summed, which
 * keeps a runner that reports totals several times from being double-counted.
 */
export class RunObserver {
  private readonly options: RunObserverOptions;
  private readonly guard: LoopGuard;
  private reported: UsageReport = {};
  private outputChars = 0;
  private stopped = false;
  private finalNotified = false;
  /** The model the agent said it is using, when it said. */
  model: string | undefined;
  /** True once the agent gave its final-answer signal. */
  finalSeen = false;
  /** True when the final-answer signal said the run ended in an error. */
  finalIsError = false;
  /** Why the loop guard stopped the run, when it did. */
  loopReason: string | undefined;

  constructor(options: RunObserverOptions) {
    this.options = options;
    this.guard = new LoopGuard(options.loop);
  }

  /** Stops reacting (no more kills or final signals); events are still recorded. Used after the run ended. */
  settle(): void {
    this.stopped = true;
  }

  /** Feeds events in order. */
  handle(events: readonly AgentEvent[]): void {
    for (const event of events) {
      this.options.transcript?.event(event);
      this.options.onActivity?.();
      this.record(event);
      if (this.stopped) continue;
      if (event.kind === "final" && !this.finalNotified) {
        this.finalNotified = true;
        this.options.onFinal?.();
      }
      const reason = this.guard.observe(event);
      if (reason !== null && this.loopReason === undefined) {
        this.loopReason = reason;
        this.options.transcript?.line("host", `stopping the run: ${reason}`);
        this.options.onLoop?.(reason);
      }
    }
  }

  /**
   * The run's usage. Reported figures are used as they are; a missing input
   * or output figure is estimated from the prompt or the output size and the
   * whole amount is then marked `estimated`, never passed off as an actual.
   */
  usage(promptChars: number, fallbackOutputChars: number): UsageAmount {
    const { inputTokens, outputTokens, cachedInputTokens, costUsd } = this.reported;
    const outputChars = this.outputChars > 0 ? this.outputChars : fallbackOutputChars;
    return {
      inputTokens: inputTokens ?? estimateTokens(promptChars),
      outputTokens: outputTokens ?? estimateTokens(outputChars),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(costUsd === undefined ? {} : { costUsd }),
      estimated: inputTokens === undefined || outputTokens === undefined,
    };
  }

  /** Merges usage a runner returned directly (an in-process runner's result). */
  addReport(report: UsageReport): void {
    this.reported = { ...this.reported, ...definedOnly(report) };
  }

  private record(event: AgentEvent): void {
    switch (event.kind) {
      case "init":
        if (event.model !== undefined) this.model = event.model;
        break;
      case "text":
      case "thinking":
        this.outputChars += event.text.length;
        break;
      case "usage":
        this.addReport(event);
        break;
      case "final":
        this.finalSeen = true;
        if (event.isError === true) this.finalIsError = true;
        break;
      default:
        break;
    }
  }
}

function definedOnly(report: UsageReport): UsageReport {
  const { inputTokens, outputTokens, cachedInputTokens, costUsd, turns } = report;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(turns === undefined ? {} : { turns }),
  };
}
