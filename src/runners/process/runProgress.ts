import type { AgentRunProgress, Clock, TimerHandle } from "../../core/types.js";
import type { AgentEvent } from "../types.js";
import { OpenCalls } from "./openCalls.js";

/** A run's row is written on activity at most this often. */
export const PROGRESS_EVERY_MS = 15_000;
/** The most of a tool's name the row holds. The name comes from the agent. */
const TOOL_NAME_LIMIT = 80;

/**
 * Keeps a run's row saying when the agent last gave a sign of life and which
 * tool call it is waiting for.
 *
 * Invariants:
 * - The row is written at most once per {@link PROGRESS_EVERY_MS}, however
 *   much the agent prints. A tool call that starts or ends in between is
 *   written when that time is over: the agent may print nothing more, and
 *   that is exactly when somebody looks.
 * - Only the tool's name is stored, never what it was called with.
 * - Nothing is written after `stop`.
 */
export class RunProgress {
  private readonly calls = new OpenCalls();
  private lastWrite: number;
  private lastSign: Date;
  private timer: TimerHandle | undefined;
  private stopped = false;

  constructor(
    private readonly clock: Pick<Clock, "now" | "setTimer">,
    private readonly write: (progress: AgentRunProgress) => void,
  ) {
    this.lastSign = clock.now();
    this.lastWrite = this.lastSign.getTime();
  }

  /** When the tool call that is open longest began (epoch milliseconds), or null. */
  get openSince(): number | null {
    return this.calls.oldest?.since ?? null;
  }

  /** The agent printed something, or a child of it was seen working. */
  sign(): void {
    this.lastSign = this.clock.now();
    if (this.lastSign.getTime() - this.lastWrite >= PROGRESS_EVERY_MS) this.flush();
  }

  /** The agent printed something that is an event. */
  event(event: AgentEvent): void {
    const before = this.calls.oldest;
    this.calls.observe(event, this.clock.now());
    if (this.calls.oldest !== before && this.timer === undefined && !this.stopped) {
      const wait = this.lastWrite + PROGRESS_EVERY_MS - this.clock.now().getTime();
      this.timer = this.clock.setTimer(() => this.flush(), Math.max(0, wait));
    }
  }

  /** Ends the reporting; the run's end is written by its executor. */
  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
  }

  private flush(): void {
    this.timer?.cancel();
    this.timer = undefined;
    if (this.stopped) return;
    this.lastWrite = this.clock.now().getTime();
    const open = this.calls.oldest;
    this.write({
      lastActivityAt: this.lastSign,
      tool:
        open === undefined
          ? null
          : { name: open.name.slice(0, TOOL_NAME_LIMIT), since: new Date(open.since) },
    });
  }
}
