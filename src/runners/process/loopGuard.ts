import type { AgentEvent } from "../types.js";

/** Limits that stop an agent which is alive but going nowhere. Zero or undefined turns a limit off. */
export interface LoopLimits {
  /** Most tool calls (or reported turns) in one run. */
  readonly maxTurns?: number;
  /** Most identical tool calls in a row. */
  readonly maxRepeatedToolCalls?: number;
  /** Most identical messages or output lines in a row. */
  readonly maxRepeatedOutput?: number;
}

/** Defaults: generous enough for real work, finite so a loop always ends. */
export const DEFAULT_LOOP_LIMITS: Required<LoopLimits> = {
  maxTurns: 400,
  maxRepeatedToolCalls: 12,
  maxRepeatedOutput: 60,
};

function signature(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "[unprintable]";
  }
}

/**
 * Watches an agent's events for the signs of a loop: too many turns, the same
 * tool call over and over, or the same output over and over.
 *
 * A wall-clock limit alone lets a looping agent spend for the whole limit.
 * This is a rule the host can compute, so no model is asked whether the agent
 * is stuck. `observe` returns the reason once, at the event that crossed a
 * limit, and null otherwise.
 */
export class LoopGuard {
  private readonly limits: Required<LoopLimits>;
  private turns = 0;
  /** Calls without a word on what they do. Apart, because such a call can wrap others, which count too. */
  private bareCalls = 0;
  private reportedTurns = 0;
  private lastTool = "";
  private toolStreak = 0;
  private lastOutput = "";
  private outputStreak = 0;
  private tripped = false;

  constructor(limits: LoopLimits = {}) {
    this.limits = { ...DEFAULT_LOOP_LIMITS, ...limits };
  }

  /** Feeds one event. Returns why the run should stop, or null. */
  observe(event: AgentEvent): string | null {
    if (this.tripped) return null;
    const reason = this.check(event);
    if (reason !== null) this.tripped = true;
    return reason;
  }

  private check(event: AgentEvent): string | null {
    const { maxTurns, maxRepeatedToolCalls, maxRepeatedOutput } = this.limits;
    if (event.kind === "tool" && event.input === undefined) {
      // Nothing says that two of them are the same, so a row of them is no loop.
      this.bareCalls += 1;
      return maxTurns > 0 && this.bareCalls > maxTurns
        ? `more than ${String(maxTurns)} tool calls in one run`
        : null;
    }
    if (event.kind === "tool") {
      this.turns += 1;
      const call = `${event.name} ${signature(event.input)}`;
      this.toolStreak = call === this.lastTool ? this.toolStreak + 1 : 1;
      this.lastTool = call;
      if (maxRepeatedToolCalls > 0 && this.toolStreak >= maxRepeatedToolCalls) {
        return `the same tool call was made ${String(this.toolStreak)} times in a row`;
      }
      if (maxTurns > 0 && this.turns > maxTurns) {
        return `more than ${String(maxTurns)} tool calls in one run`;
      }
      return null;
    }
    if (event.kind === "usage") {
      // Usage events are per step and add up, like every other usage figure.
      this.reportedTurns += event.turns ?? 0;
      if (maxTurns > 0 && this.reportedTurns > maxTurns) {
        return `more than ${String(maxTurns)} turns in one run`;
      }
      return null;
    }
    const output =
      event.kind === "text" ? event.text : event.kind === "raw" ? event.line : undefined;
    if (output === undefined || output.trim() === "") return null;
    this.outputStreak = output === this.lastOutput ? this.outputStreak + 1 : 1;
    this.lastOutput = output;
    if (maxRepeatedOutput > 0 && this.outputStreak >= maxRepeatedOutput) {
      return `the same output was repeated ${String(this.outputStreak)} times in a row`;
    }
    return null;
  }
}
