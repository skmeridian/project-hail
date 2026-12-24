import type { JsonValue, LogFields, Logger } from "../core/types.js";
import { redact } from "../util/redact.js";

/** Severity of a log record. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** One log event after redaction, as every sink receives it. */
export interface LogRecord {
  readonly ts: Date;
  readonly level: LogLevel;
  /** Dotted lowercase event name; a stable contract. */
  readonly event: string;
  /** Structured fields, already redacted, with no `undefined` and no `Date`. */
  readonly fields: Readonly<Record<string, JsonValue>>;
}

/**
 * Where log records go. `write` is synchronous and cheap (buffer or append);
 * `flush` sends whatever is buffered and never rejects. A sink never sees an
 * unredacted value.
 */
export interface LogSink {
  write(record: LogRecord): void;
  flush(): Promise<void>;
}

/** What the logger is built from. */
export interface LoggerOptions {
  readonly sinks: readonly LogSink[];
  readonly now: () => Date;
  /** Records below this level are not written. Default `info`. */
  readonly minLevel?: LogLevel;
  /** Fields added to every event, such as the host role. */
  readonly base?: LogFields;
}

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = { debug: 0, info: 1, warn: 2, error: 3 };
const EVENT_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const SECRET_FIELD =
  /(?:^|[_.-])(?:token|secret|password|passwd|authorization|cookie|credential|api_?key|private_?key)s?$/iu;
const ERROR_SUFFIXES: readonly string[] = [".failed", ".error", ".crashed"];
const WARN_SUFFIXES: readonly string[] = [
  ".blocked",
  ".rejected",
  ".refused",
  ".lost",
  ".exhausted",
  ".dropped",
  ".retry",
];

/** Placeholder written instead of the value of a field whose name says it holds a credential. */
export const REDACTED_FIELD = "[REDACTED:field]";

/** Event name used when a caller passes a name that is not dotted lowercase. */
export const INVALID_EVENT_NAME = "log.invalid-event-name";

function isLogLevel(value: unknown): value is LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

/**
 * The level of an event. An explicit `level` field wins; otherwise the name
 * decides, so call sites stay one line: names ending in `.failed`, `.error`
 * or `.crashed` are errors, names ending in `.blocked`, `.rejected`,
 * `.refused`, `.lost`, `.exhausted`, `.dropped` or `.retry` are warnings,
 * and everything else is informational.
 */
export function levelOf(event: string, fields: LogFields): LogLevel {
  if (isLogLevel(fields["level"])) return fields["level"];
  if (ERROR_SUFFIXES.some((suffix) => event.endsWith(suffix))) return "error";
  if (WARN_SUFFIXES.some((suffix) => event.endsWith(suffix))) return "warn";
  return "info";
}

function redactValue(key: string, value: JsonValue | Date, depth: number): JsonValue {
  if (SECRET_FIELD.test(key) && value !== null && typeof value !== "boolean") return REDACTED_FIELD;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string") return redact(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || typeof value === "boolean") return value;
  if (depth >= 6) return "[truncated]";
  if (Array.isArray(value)) {
    return value.map((item: JsonValue) => redactValue("", item, depth + 1));
  }
  const out: Record<string, JsonValue> = {};
  for (const [childKey, child] of Object.entries(value)) {
    out[childKey] = redactValue(childKey, child, depth + 1);
  }
  return out;
}

/**
 * Makes fields safe to write: secret-shaped text is redacted, the value of a
 * field whose name says it is a credential is replaced whatever it looks
 * like, dates become ISO strings, non-finite numbers become null, and
 * `undefined` is dropped.
 *
 * Invariant: no value reaches a sink without passing through here.
 */
export function redactFields(fields: LogFields): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    out[key] = redactValue(key, value, 0);
  }
  return out;
}

/**
 * Renders a record as one JSON line: `ts`, `level` and `event` first, then
 * the fields. A field named like one of those three is written with a
 * `field_` prefix rather than replacing it. The line has no line break
 * inside it, so one line is always one record.
 */
export function formatJsonLine(record: LogRecord): string {
  const out: Record<string, JsonValue> = {
    ts: record.ts.toISOString(),
    level: record.level,
    event: record.event,
  };
  for (const [key, value] of Object.entries(record.fields)) {
    if (key === "level") continue;
    out[key === "ts" || key === "event" ? `field_${key}` : key] = value;
  }
  return JSON.stringify(out);
}

class SinkLogger implements Logger {
  constructor(
    private readonly options: LoggerOptions,
    private readonly base: LogFields,
  ) {}

  event(name: string, fields: LogFields = {}): void {
    const merged: LogFields = { ...this.base, ...fields };
    const valid = EVENT_NAME.test(name);
    const event = valid ? name : INVALID_EVENT_NAME;
    const level = valid ? levelOf(name, merged) : "warn";
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.options.minLevel ?? "info"]) return;
    const record: LogRecord = {
      ts: this.options.now(),
      level,
      event,
      fields: redactFields(valid ? merged : { ...merged, original_event: name.slice(0, 120) }),
    };
    for (const sink of this.options.sinks) {
      try {
        sink.write(record);
      } catch {
        // A sink that cannot write must not fail the work being logged.
      }
    }
  }

  child(fields: LogFields): Logger {
    return new SinkLogger(this.options, { ...this.base, ...fields });
  }
}

/**
 * Builds the core `Logger` over a set of sinks. Every event is given a
 * timestamp and a level, redacted, and handed to each sink; a sink that
 * throws is skipped. A name that is not dotted lowercase is logged as
 * {@link INVALID_EVENT_NAME} with the original name as a field, so a typo is
 * visible instead of silently creating a new event name.
 */
export function createLogger(options: LoggerOptions): Logger {
  return new SinkLogger(options, options.base ?? {});
}

/**
 * A sink that writes each record as one JSON line through `writeLine`
 * (normally standard output, the interface every log collector reads).
 * The line is passed without a trailing newline.
 */
export function jsonLineSink(writeLine: (line: string) => void): LogSink {
  return {
    write: (record) => {
      writeLine(formatJsonLine(record));
    },
    flush: () => Promise.resolve(),
  };
}

/** Flushes several sinks; resolves when all have settled and never rejects. */
export async function flushSinks(sinks: readonly LogSink[]): Promise<void> {
  await Promise.allSettled(sinks.map((sink) => sink.flush()));
}
