import type { AgentEvent } from "../types.js";

/** A tool call that has started and whose result has not come yet. */
export interface OpenCall {
  readonly id: string | undefined;
  readonly name: string;
  readonly input: unknown;
  /** Epoch milliseconds. */
  readonly since: number;
}

/**
 * Follows which tool calls of a run are open, from its events alone.
 *
 * Invariants: a result is matched to a call by its id, and without an id only
 * when a single call is open, never by a guess among several. A call without
 * an id counts as ended as soon as the agent goes on (it speaks, calls
 * another tool), because some tools never report a result. After the final
 * answer nothing is open.
 */
export class OpenCalls {
  private readonly calls: OpenCall[] = [];

  /**
   * The call that has been open longest, or undefined when none is. One that
   * says what it does goes before one that does not: that is a wrapper, and
   * what the agent waits for is inside it.
   */
  get oldest(): OpenCall | undefined {
    return this.calls.find((call) => call.input !== undefined) ?? this.calls[0];
  }

  /** Feeds one event. Returns the call a result ended, when it is known. */
  observe(event: AgentEvent, at: Date): OpenCall | undefined {
    if (event.kind === "tool-result") return this.end(event.id);
    if (event.kind === "final") this.calls.length = 0;
    if (event.kind === "tool" || event.kind === "text") {
      const kept = this.calls.filter((call) => call.id !== undefined);
      this.calls.splice(0, this.calls.length, ...kept);
    }
    if (event.kind === "tool") {
      this.calls.push({
        id: event.id,
        name: event.name,
        input: event.input,
        since: at.getTime(),
      });
    }
    return undefined;
  }

  private end(id: string | undefined): OpenCall | undefined {
    const only = this.calls.length === 1 ? 0 : -1;
    const at = id === undefined ? only : this.calls.findIndex((call) => call.id === id);
    return at < 0 ? undefined : this.calls.splice(at, 1)[0];
  }
}
