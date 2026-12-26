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
  /** Called with every event. */
  readonly onEvent?: (event: AgentEvent) => void;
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
 * Usage rule: each `usage` event reports ONE step (one model call, one turn),
 * and the run's usage is the SUM of its events, field by field. An adapter
 * whose CLI prints running totals must turn them into per-step differences
 * (or emit a single event at the end). The usage an in-process runner
 * returns with its result is the run's total: it replaces the summed events
 * for every field it carries.
 */
export class RunObserver {
  private readonly options: RunObserverOptions;
  private readonly guard: LoopGuard;
  private reported: UsageReport = {};
  private outputChars = 0;
  /** Messages of text, and whether the model was seen thinking. */
  private texts = 0;
  private thought = false;
  private stopped = false;
  private finalNotified = false;
  private toolUsed = false;
  /** Set for a runner in this process, whose every event the host sees. A CLI may say less than it did. */
  silenceIsProof = false;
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
      this.options.onEvent?.(event);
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

  /**
   * True only when it is certain that the model produced nothing: no tool was
   * used, nothing was thought, and the provider reported zero output tokens.
   * Without a figure, silence is enough only where {@link silenceIsProof}.
   *
   * To be asked only about an end the adapter classified as the provider's
   * refusal. That refusal may arrive as text, so one message is taken for it.
   * With a second one the model may have spoken, whatever figure was reported.
   */
  provesNoOutput(): boolean {
    if (this.toolUsed || this.thought || this.texts > 1) return false;
    const { outputTokens } = this.reported;
    if (outputTokens !== undefined) return outputTokens === 0;
    return this.silenceIsProof && this.outputChars === 0;
  }

  /** Takes a run total a runner returned directly (an in-process runner's result) over the summed events. */
  addReport(report: UsageReport): void {
    this.reported = { ...this.reported, ...definedOnly(report) };
  }

  private addStep(step: UsageReport): void {
    const sum = { ...this.reported } as { -readonly [K in keyof UsageReport]: UsageReport[K] };
    for (const [field, amount] of Object.entries(definedOnly(step)) as [
      keyof UsageReport,
      number,
    ][]) {
      sum[field] = (sum[field] ?? 0) + amount;
    }
    this.reported = sum;
  }

  private record(event: AgentEvent): void {
    switch (event.kind) {
      case "init":
        if (event.model !== undefined) this.model = event.model;
        break;
      case "text":
        if (event.text.trim() !== "") this.texts += 1;
        this.outputChars += event.text.length;
        break;
      case "thinking":
        this.thought = true;
        this.outputChars += event.text.length;
        break;
      case "tool":
      case "tool-result":
        this.toolUsed = true;
        break;
      case "usage":
        this.addStep(event);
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
