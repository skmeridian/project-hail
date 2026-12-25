import { sanitiseFields } from "../core/log.js";
import type { JsonValue, LogFields } from "../core/types.js";

/**
 * A minimal tracer with W3C Trace Context propagation, written against the
 * W3C Recommendation "Trace Context" Level 1 of 23 November 2021
 * (https://www.w3.org/TR/trace-context/, checked 2026-12-24). Tracing is
 * optional and off by default; {@link noopTracer} is what runs then.
 */

/** The identity of a span and whether its trace is being recorded. */
export interface SpanContext {
  /** 32 lowercase hexadecimal characters, not all zero. */
  readonly traceId: string;
  /** 16 lowercase hexadecimal characters, not all zero. */
  readonly spanId: string;
  readonly sampled: boolean;
}

/** The role of a span in a request, as OTLP names them. */
export type SpanKind = "internal" | "server" | "client" | "producer" | "consumer";

/** How a span ended. `unset` means nothing was said, which backends read as success. */
export type SpanStatus = "unset" | "ok" | "error";

/** A span that has ended, ready for export. Attributes are already redacted. */
export interface FinishedSpan {
  readonly context: SpanContext;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly kind: SpanKind;
  readonly start: Date;
  readonly end: Date;
  readonly attributes: Readonly<Record<string, JsonValue>>;
  readonly status: SpanStatus;
  /** Only with status `error`; redacted. */
  readonly message: string | null;
}

/** A span in progress. */
export interface Span {
  readonly context: SpanContext;
  /** Adds or replaces attributes. Ignored after `end`. */
  setAttributes(fields: LogFields): void;
  /** Ends the span. Only the first call counts. */
  end(status?: SpanStatus, message?: string): void;
}

/** Options for starting a span. */
export interface SpanOptions {
  /** The parent, from an enclosing span or from {@link parseTraceparent}. Without one a new trace starts. */
  readonly parent?: SpanContext;
  readonly kind?: SpanKind;
  readonly attributes?: LogFields;
}

/** Starts spans. One trace per job: the job span is the root and forge calls, agent runs and git operations are its children. */
export interface Tracer {
  startSpan(name: string, options?: SpanOptions): Span;
}

/** Receives finished spans of sampled traces. `add` is cheap; `flush` sends and never rejects. */
export interface SpanSink {
  add(span: FinishedSpan): void;
  flush(): Promise<void>;
}

/** Source of new identifiers. Injected so tests are deterministic. */
export interface IdSource {
  /** 32 lowercase hexadecimal characters. */
  traceId(): string;
  /** 16 lowercase hexadecimal characters. */
  spanId(): string;
}

const HEX2 = /^[0-9a-f]{2}$/u;
const TRACE_ID = /^[0-9a-f]{32}$/u;
const SPAN_ID = /^[0-9a-f]{16}$/u;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);

/**
 * Parses a `traceparent` header value. Returns null for anything the
 * specification says to ignore, in which case the caller starts a new trace:
 * a malformed value, upper-case hexadecimal, version `ff`, an all-zero trace
 * or parent id, or a version `00` value with anything after the flags. For a
 * later version, the first four fields are used and further `-`-separated
 * fields are not interpreted. The value is untrusted input; nothing but the
 * three parsed fields is kept.
 */
export function parseTraceparent(header: string): SpanContext | null {
  const value = header.trim();
  if (value.length < 55) return null;
  const version = value.slice(0, 2);
  const traceId = value.slice(3, 35);
  const spanId = value.slice(36, 52);
  const flags = value.slice(53, 55);
  if (value[2] !== "-" || value[35] !== "-" || value[52] !== "-") return null;
  if (!HEX2.test(version) || version === "ff") return null;
  if (!TRACE_ID.test(traceId) || traceId === ZERO_TRACE) return null;
  if (!SPAN_ID.test(spanId) || spanId === ZERO_SPAN) return null;
  if (!HEX2.test(flags)) return null;
  if (version === "00" ? value.length !== 55 : value.length > 55 && value[55] !== "-") return null;
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
}

/** Formats a context as a version `00` `traceparent` value. Only the sampled flag is ever set. */
export function formatTraceparent(context: SpanContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}

/** What a tracer is built from. */
export interface TracerOptions {
  readonly now: () => Date;
  readonly ids: IdSource;
  readonly sink: SpanSink;
  /** Whether a trace started here is recorded. A span with a parent follows the parent's decision. Default true. */
  readonly sampleNewTraces?: boolean;
}

function validId(candidate: string, pattern: RegExp, zero: string, fallback: string): string {
  return pattern.test(candidate) && candidate !== zero ? candidate : fallback;
}

/**
 * Builds a tracer. A span of an unsampled trace still has a context, so the
 * decision propagates, but it is never handed to the sink. Attributes and
 * the error message pass through the log redactor when the span ends. A
 * failing sink does not reach the code being traced.
 */
export function createTracer(options: TracerOptions): Tracer {
  return {
    startSpan: (name, spanOptions = {}) => {
      const parent = spanOptions.parent;
      const context: SpanContext = {
        // An id source that misbehaves must not produce an id the specification forbids.
        traceId:
          parent?.traceId ??
          validId(options.ids.traceId(), TRACE_ID, ZERO_TRACE, "1".padStart(32, "0")),
        spanId: validId(options.ids.spanId(), SPAN_ID, ZERO_SPAN, "1".padStart(16, "0")),
        sampled: parent?.sampled ?? options.sampleNewTraces ?? true,
      };
      const start = options.now();
      let attributes: LogFields = spanOptions.attributes ?? {};
      let ended = false;
      return {
        context,
        setAttributes: (fields) => {
          if (!ended) attributes = { ...attributes, ...fields };
        },
        end: (status = "unset", message) => {
          if (ended) return;
          ended = true;
          if (!context.sampled) return;
          const safeMessage = sanitiseFields({ message })["message"];
          try {
            options.sink.add({
              context,
              parentSpanId: parent?.spanId ?? null,
              name,
              kind: spanOptions.kind ?? "internal",
              start,
              end: options.now(),
              attributes: sanitiseFields(attributes),
              status,
              message: status === "error" && typeof safeMessage === "string" ? safeMessage : null,
            });
          } catch {
            // Tracing is never allowed to fail the traced work.
          }
        },
      };
    },
  };
}

const NOOP_CONTEXT: SpanContext = {
  traceId: "1".padStart(32, "0"),
  spanId: "1".padStart(16, "0"),
  sampled: false,
};

/** The tracer used when tracing is off: every span is unsampled and nothing is recorded or sent. */
export const noopTracer: Tracer = {
  startSpan: (_name, options = {}) => ({
    context: options.parent ?? NOOP_CONTEXT,
    setAttributes: () => undefined,
    end: () => undefined,
  }),
};
