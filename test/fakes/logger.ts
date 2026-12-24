import type { LogFields, Logger } from "../../src/core/types.js";

/** One recorded log event. */
export interface LoggedEvent {
  readonly name: string;
  readonly fields: LogFields;
}

/** A logger that keeps events in memory so tests can assert on names and fields. */
export class MemoryLogger implements Logger {
  readonly events: LoggedEvent[];
  private readonly base: LogFields;

  constructor(events: LoggedEvent[] = [], base: LogFields = {}) {
    this.events = events;
    this.base = base;
  }

  event(name: string, fields: LogFields = {}): void {
    this.events.push({ name, fields: { ...this.base, ...fields } });
  }

  child(fields: LogFields): Logger {
    return new MemoryLogger(this.events, { ...this.base, ...fields });
  }

  /** Names of every recorded event, in order. */
  names(): string[] {
    return this.events.map((entry) => entry.name);
  }
}
