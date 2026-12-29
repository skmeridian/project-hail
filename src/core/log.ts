import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redact } from "../util/redact.js";
import type { JsonValue, LogFields, Logger } from "./types.js";

/**
 * Where finished log lines go. A sink receives one complete, already redacted
 * JSON document per call, without a trailing newline.
 */
export interface LogSink {
  write(line: string): void;
}

/** Severity derived from the event name; see {@link levelOf}. */
export type LogLevel = "info" | "warn" | "error";

/** Field names the logger writes itself; a caller's field of the same name is dropped. */
const RESERVED = new Set(["ts", "level", "event"]);

/** A string stored under a name like this is replaced whole, whatever it looks like. */
const SECRET_FIELD =
  /secret|passw(?:or)?d|token|authorization|credential|api[_-]?key|private[_-]?key|cookie/iu;

const FIELD_PLACEHOLDER = "[REDACTED:field]";
const MAX_STRING = 8000;
const MAX_DEPTH = 6;

/** Matches a well-formed event name: dotted lowercase segments, as in `job.done`. */
export const EVENT_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;

/**
 * The level of an event, from its last segment. Event names are the stable
 * contract, so the level is derived from the name and can never disagree with it.
 */
export function levelOf(event: string): LogLevel {
  const last = event.slice(event.lastIndexOf(".") + 1);
  if (last === "failed" || last === "error" || last === "crash") return "error";
  if (last === "retry" || last === "lease-lost" || last === "skipped" || last === "warn") {
    return "warn";
  }
  return "info";
}

function sanitiseString(key: string, value: string): string {
  if (SECRET_FIELD.test(key)) return FIELD_PLACEHOLDER;
  const clean = redact(value);
  return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}...[truncated]` : clean;
}

function sanitise(key: string, value: unknown, depth: number): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string") return sanitiseString(key, value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "invalid-date" : value.toISOString();
  }
  if (value instanceof Error) return sanitiseString(key, `${value.name}: ${value.message}`);
  if (typeof value !== "object") return `[${typeof value}]`;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    return value.map((item: unknown) => sanitise(key, item, depth + 1) ?? null);
  }
  const out: Record<string, JsonValue> = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    const clean = sanitise(childKey, childValue, depth + 1);
    if (clean !== undefined) out[childKey] = clean;
  }
  return out;
}

/**
 * Turns log fields into plain JSON with every secret removed: secret-shaped
 * substrings are redacted, a string stored under a secret-like field name is
 * replaced whole, dates become ISO strings, and depth and length are bounded.
 * Numbers are kept as they are, so a counter such as `tokens_in` survives.
 *
 * Invariant: no value reaches a sink without passing through here.
 */
export function sanitiseFields(fields: LogFields): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (RESERVED.has(key)) continue;
    const clean = sanitise(key, value, 0);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/** Dependencies of {@link createLogger}. */
export interface LoggerOptions {
  /** Source of the `ts` field. Only `now` is used. */
  readonly clock: { now(): Date };
  /** Every sink receives every line. A sink that throws is skipped for that line. */
  readonly sinks: readonly LogSink[];
  /** Fields added to every event. */
  readonly base?: LogFields;
}

/**
 * Creates the structured logger: one JSON document per event with `ts`,
 * `level` and `event` first, then the redacted fields.
 *
 * Invariants: a secret never reaches a sink (see {@link sanitiseFields}), and
 * logging never throws, so a full disk or a closed pipe cannot fail a job.
 */
export function createLogger(options: LoggerOptions): Logger {
  const base = options.base ?? {};
  return {
    event(name: string, fields: LogFields = {}): void {
      try {
        const valid = EVENT_NAME.test(name);
        const event = valid ? name : "log.invalid-event-name";
        const line = JSON.stringify({
          ts: options.clock.now().toISOString(),
          level: levelOf(event),
          event,
          ...sanitiseFields(valid ? { ...base, ...fields } : { ...base, ...fields, name }),
        });
        for (const sink of options.sinks) {
          try {
            sink.write(line);
          } catch {
            // A broken sink must not take the others, or the job, down with it.
          }
        }
      } catch {
        // Serialisation of an unexpected value failed; dropping one line is the safe outcome.
      }
    },
    child(fields: LogFields): Logger {
      return createLogger({ ...options, base: { ...base, ...fields } });
    },
  };
}

/** A sink that writes JSON lines to standard output, the interface every log collector reads. */
export function stdoutSink(): LogSink {
  return {
    write(line: string): void {
      process.stdout.write(`${line}\n`);
    },
  };
}

/**
 * A sink that appends JSON lines to a file, creating its directory on first
 * use. The file is a convenience copy on local disk, never state: losing it
 * loses no work and no decision.
 */
export function fileSink(path: string): LogSink {
  let prepared = false;
  return {
    write(line: string): void {
      if (!prepared) {
        mkdirSync(dirname(path), { recursive: true });
        prepared = true;
      }
      appendFileSync(path, `${line}\n`, { encoding: "utf8" });
    },
  };
}
