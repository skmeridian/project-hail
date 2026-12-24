import type { LogSink } from "../core/log.js";
import type { JsonValue } from "../core/types.js";
import {
  BoundedBuffer,
  OTLP_SCOPE,
  otlpResource,
  sendOtlp,
  toAttributes,
  unixNanos,
} from "./otlp.js";
import type { OtlpDeps, OtlpTarget } from "./otlp.js";

/** OTLP severity numbers (DEBUG, INFO, WARN, ERROR). A level outside the map is sent as unspecified (0). */
const SEVERITY: Readonly<Record<string, number>> = { debug: 5, info: 9, warn: 13, error: 17 };

const TRACE_ID = /^[0-9a-f]{32}$/u;
const SPAN_ID = /^[0-9a-f]{16}$/u;

/** One line of the core logger read back into its parts. */
export interface ParsedLogLine {
  readonly ts: Date;
  readonly level: string;
  readonly event: string;
  /** Everything except `ts`, `level` and `event`. Already redacted by the logger. */
  readonly fields: Readonly<Record<string, JsonValue>>;
}

/**
 * Reads a JSON line written by the core logger. Returns null for anything
 * that is not such a line (not JSON, not an object, no valid `ts` or
 * `event`), so a sink never forwards text it does not understand.
 */
export function parseLogLine(line: string): ParsedLogLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { ts, level, event, ...fields } = parsed as Record<string, JsonValue>;
  if (typeof ts !== "string" || typeof event !== "string") return null;
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return null;
  return { ts: at, level: typeof level === "string" ? level : "", event, fields };
}

function encodeRecord(record: ParsedLogLine): Record<string, unknown> {
  const { trace_id: traceId, span_id: spanId, ...rest } = record.fields;
  const time = unixNanos(record.ts);
  const out: Record<string, unknown> = {
    timeUnixNano: time,
    observedTimeUnixNano: time,
    severityNumber: SEVERITY[record.level] ?? 0,
    severityText: record.level.toUpperCase(),
    eventName: record.event,
    body: { stringValue: record.event },
    attributes: toAttributes(rest),
  };
  // A record logged inside a span carries its ids in the fields; OTLP has dedicated places for them.
  if (typeof traceId === "string" && TRACE_ID.test(traceId)) out["traceId"] = traceId;
  if (typeof spanId === "string" && SPAN_ID.test(spanId)) out["spanId"] = spanId;
  return out;
}

/**
 * Encodes log records as an OTLP `ExportLogsServiceRequest` in JSON. The
 * event name is the body and the `eventName`; the structured fields are the
 * attributes. Pure.
 */
export function encodeOtlpLogs(
  records: readonly ParsedLogLine[],
  resource: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return {
    resourceLogs: [
      {
        resource: otlpResource(resource),
        scopeLogs: [{ scope: OTLP_SCOPE, logRecords: records.map(encodeRecord) }],
      },
    ],
  };
}

/** What the OTLP log sink is built from. */
export interface OtlpLogSinkOptions {
  readonly target: OtlpTarget;
  readonly resource: Readonly<Record<string, string>>;
  /** Lines kept between flushes; the oldest are dropped beyond it. Default 2000. */
  readonly maxBuffered?: number;
  /** Records per request. Default 500. */
  readonly batchSize?: number;
}

/** A core log sink that pushes over OTLP. `flush` sends what is buffered and never rejects. */
export interface OtlpLogSink extends LogSink {
  flush(): Promise<void>;
  /** Lines dropped because the buffer was full or the line could not be read. */
  dropped(): number;
}

/**
 * Builds a sink for the core logger that buffers lines and posts them on
 * `flush` (after each job and at exit).
 *
 * It is an optional second destination: standard output stays the primary
 * log, so a collector outage costs nothing but this copy. The lines it gets
 * are already redacted by the logger. The sink never logs about its own
 * failures (that would feed itself), and records that a failed request
 * carried are not re-queued.
 */
export function createOtlpLogSink(deps: OtlpDeps, options: OtlpLogSinkOptions): OtlpLogSink {
  const buffer = new BoundedBuffer<string>(options.maxBuffered ?? 2000);
  const batchSize = Math.max(1, options.batchSize ?? 500);
  const quiet: OtlpDeps = { post: deps.post, sleep: deps.sleep, now: deps.now };
  let unreadable = 0;
  return {
    write: (line) => {
      buffer.add(line);
    },
    flush: async () => {
      const records: ParsedLogLine[] = [];
      for (const line of buffer.take()) {
        const record = parseLogLine(line);
        if (record === null) unreadable += 1;
        else records.push(record);
      }
      for (let at = 0; at < records.length; at += batchSize) {
        try {
          const body = encodeOtlpLogs(records.slice(at, at + batchSize), options.resource);
          const result = await sendOtlp(quiet, options.target, "logs", body);
          if (!result.ok) return;
        } catch {
          return;
        }
      }
    },
    dropped: () => buffer.dropped + unreadable,
  };
}
