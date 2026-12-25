import {
  BoundedBuffer,
  OTLP_SCOPE,
  otlpResource,
  sendOtlp,
  toAttributes,
  unixNanos,
} from "./otlp.js";
import type { OtlpDeps, OtlpTarget } from "./otlp.js";
import type { FinishedSpan, SpanKind, SpanSink, SpanStatus } from "./tracing.js";

/** OTLP `SpanKind` enum values. */
const KIND: Readonly<Record<SpanKind, number>> = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
};

/** OTLP `StatusCode` enum values. */
const STATUS: Readonly<Record<SpanStatus, number>> = { unset: 0, ok: 1, error: 2 };

function encodeSpan(span: FinishedSpan): Record<string, unknown> {
  const out: Record<string, unknown> = {
    traceId: span.context.traceId,
    spanId: span.context.spanId,
    name: span.name,
    kind: KIND[span.kind],
    startTimeUnixNano: unixNanos(span.start),
    endTimeUnixNano: unixNanos(span.end),
    attributes: toAttributes(span.attributes),
  };
  if (span.parentSpanId !== null) out["parentSpanId"] = span.parentSpanId;
  if (span.status !== "unset") {
    out["status"] =
      span.message === null
        ? { code: STATUS[span.status] }
        : { code: STATUS[span.status], message: span.message };
  }
  return out;
}

/** Encodes finished spans as an OTLP `ExportTraceServiceRequest` in JSON. Ids are hexadecimal strings. Pure. */
export function encodeOtlpTraces(
  spans: readonly FinishedSpan[],
  resource: Readonly<Record<string, string>>,
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: otlpResource(resource),
        scopeSpans: [{ scope: OTLP_SCOPE, spans: spans.map(encodeSpan) }],
      },
    ],
  };
}

/** What the OTLP span sink is built from. */
export interface OtlpSpanSinkOptions {
  readonly target: OtlpTarget;
  readonly resource: Readonly<Record<string, string>>;
  /** Spans kept between flushes; the oldest are dropped beyond it. Default 2000. */
  readonly maxBuffered?: number;
}

/**
 * Builds a span sink that buffers finished spans and posts them on `flush`
 * (after each job and at exit). Spans of a failed request are not re-queued:
 * traces are a diagnostic aid, never a record anything depends on.
 */
export function createOtlpSpanSink(deps: OtlpDeps, options: OtlpSpanSinkOptions): SpanSink {
  const buffer = new BoundedBuffer<FinishedSpan>(options.maxBuffered ?? 2000);
  return {
    add: (span) => {
      buffer.add(span);
    },
    flush: async () => {
      const spans = buffer.take();
      if (spans.length === 0) return;
      try {
        await sendOtlp(deps, options.target, "traces", encodeOtlpTraces(spans, options.resource));
      } catch {
        deps.log?.event("otlp.export.failed", { signal: "traces", status: null, attempts: 0 });
      }
    },
  };
}
