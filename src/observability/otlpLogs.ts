import type { LogLevel, LogRecord, LogSink } from "./logging.js";
import {
  BoundedBuffer,
  OTLP_SCOPE,
  otlpResource,
  sendOtlp,
  toAttributes,
  unixNanos,
} from "./otlp.js";
import type { OtlpDeps, OtlpTarget } from "./otlp.js";

/** OTLP severity numbers for the four levels (DEBUG, INFO, WARN, ERROR). */
const SEVERITY: Readonly<Record<LogLevel, number>> = { debug: 5, info: 9, warn: 13, error: 17 };

const TRACE_ID = /^[0-9a-f]{32}$/u;
const SPAN_ID = /^[0-9a-f]{16}$/u;

function encodeRecord(record: LogRecord): Record<string, unknown> {
  const { trace_id: traceId, span_id: spanId, ...rest } = record.fields;
  const time = unixNanos(record.ts);
  const out: Record<string, unknown> = {
    timeUnixNano: time,
    observedTimeUnixNano: time,
    severityNumber: SEVERITY[record.level],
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
  records: readonly LogRecord[],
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
  /** Records kept between flushes; the oldest are dropped beyond it. Default 2000. */
  readonly maxBuffered?: number;
  /** Records per request. Default 500. */
  readonly batchSize?: number;
}

/** An OTLP log sink, with a count of what it had to drop. */
export interface OtlpLogSink extends LogSink {
  /** Records dropped because the buffer was full. */
  dropped(): number;
}

/**
 * Builds a log sink that buffers records and posts them on `flush`.
 *
 * It is an optional second destination: standard output stays the primary
 * log, so a collector outage costs nothing but this copy. The sink never
 * logs about its own failures (that would feed itself), and records that a
 * failed request carried are not re-queued.
 */
export function createOtlpLogSink(deps: OtlpDeps, options: OtlpLogSinkOptions): OtlpLogSink {
  const buffer = new BoundedBuffer<LogRecord>(options.maxBuffered ?? 2000);
  const batchSize = Math.max(1, options.batchSize ?? 500);
  const quiet: OtlpDeps = { post: deps.post, sleep: deps.sleep, now: deps.now };
  return {
    write: (record) => {
      buffer.add(record);
    },
    flush: async () => {
      const records = buffer.take();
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
    dropped: () => buffer.dropped,
  };
}
