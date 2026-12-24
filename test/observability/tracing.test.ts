import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { randomIdSource } from "../../src/observability/node.js";
import { createOtlpSpanSink, encodeOtlpTraces } from "../../src/observability/otlpTraces.js";
import {
  createTracer,
  formatTraceparent,
  noopTracer,
  parseTraceparent,
} from "../../src/observability/tracing.js";
import { FakeClock } from "../fakes/clock.js";
import { countingIds, MemorySpanSink, otlpDeps } from "./fakes.js";

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";

describe("parseTraceparent", () => {
  it("parses a version 00 value and reads the sampled bit by mask", () => {
    assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}-01`), {
      traceId: TRACE,
      spanId: SPAN,
      sampled: true,
    });
    assert.equal(parseTraceparent(`00-${TRACE}-${SPAN}-00`)?.sampled, false);
    assert.equal(parseTraceparent(`00-${TRACE}-${SPAN}-03`)?.sampled, true);
    assert.equal(parseTraceparent(`00-${TRACE}-${SPAN}-02`)?.sampled, false);
    assert.equal(parseTraceparent(`  00-${TRACE}-${SPAN}-01\r\n`)?.traceId, TRACE);
  });

  it("ignores everything the specification says to ignore", () => {
    const invalid = [
      "",
      "garbage",
      `ff-${TRACE}-${SPAN}-01`,
      `00-${"0".repeat(32)}-${SPAN}-01`,
      `00-${TRACE}-${"0".repeat(16)}-01`,
      `00-${TRACE.toUpperCase()}-${SPAN}-01`,
      `00-${TRACE}-${SPAN.toUpperCase()}-01`,
      `00-${TRACE}-${SPAN}-0g`,
      `0-${TRACE}-${SPAN}-01`,
      `00_${TRACE}-${SPAN}-01`,
      `00-${TRACE}-${SPAN}-01-extra`,
      `00-${TRACE.slice(1)}-${SPAN}-01`,
      `01-${TRACE}-${SPAN}-01extra`,
    ];
    for (const value of invalid) assert.equal(parseTraceparent(value), null, value);
  });

  it("uses the known fields of a later version and ignores what follows", () => {
    assert.deepEqual(parseTraceparent(`01-${TRACE}-${SPAN}-01-future-field`), {
      traceId: TRACE,
      spanId: SPAN,
      sampled: true,
    });
    assert.equal(parseTraceparent(`cc-${TRACE}-${SPAN}-00`)?.sampled, false);
  });

  it("round-trips through formatTraceparent", () => {
    const value = `00-${TRACE}-${SPAN}-01`;
    const parsed = parseTraceparent(value);
    assert.ok(parsed);
    assert.equal(formatTraceparent(parsed), value);
    assert.equal(formatTraceparent({ ...parsed, sampled: false }), `00-${TRACE}-${SPAN}-00`);
  });
});

function setup(sampleNewTraces?: boolean) {
  const clock = new FakeClock();
  const sink = new MemorySpanSink();
  const tracer = createTracer({
    now: () => clock.now(),
    ids: countingIds(),
    sink,
    ...(sampleNewTraces === undefined ? {} : { sampleNewTraces }),
  });
  return { clock, sink, tracer };
}

describe("createTracer", () => {
  it("records a root span and a child in the same trace with times from the clock", () => {
    const { clock, sink, tracer } = setup();
    const root = tracer.startSpan("job", { attributes: { kind: "run.merge" } });
    clock.advance(10);
    const child = tracer.startSpan("forge.request", { parent: root.context, kind: "client" });
    clock.advance(5);
    child.end("ok");
    root.end();
    assert.equal(sink.spans.length, 2);
    const [first, second] = sink.spans;
    assert.equal(first?.name, "forge.request");
    assert.equal(first?.context.traceId, root.context.traceId);
    assert.equal(first?.parentSpanId, root.context.spanId);
    assert.equal(first?.kind, "client");
    assert.equal(first?.status, "ok");
    assert.equal((first?.end.getTime() ?? 0) - (first?.start.getTime() ?? 0), 5);
    assert.equal(second?.parentSpanId, null);
    assert.deepEqual(second?.attributes, { kind: "run.merge" });
    assert.equal((second?.end.getTime() ?? 0) - (second?.start.getTime() ?? 0), 15);
  });

  it("continues an incoming trace and follows its sampling decision", () => {
    const { sink, tracer } = setup();
    const incoming = parseTraceparent(`00-${TRACE}-${SPAN}-00`);
    assert.ok(incoming);
    const span = tracer.startSpan("job", { parent: incoming });
    assert.equal(span.context.traceId, TRACE);
    assert.equal(span.context.sampled, false);
    span.end();
    assert.deepEqual(sink.spans, []);
  });

  it("does not record new traces when sampling is off, but still hands out a context", () => {
    const { sink, tracer } = setup(false);
    const span = tracer.startSpan("job");
    span.end();
    assert.match(formatTraceparent(span.context), /^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/u);
    assert.deepEqual(sink.spans, []);
  });

  it("ends once, ignores later attributes, and redacts what it exports", () => {
    const { sink, tracer } = setup();
    const span = tracer.startSpan("agent.run");
    span.setAttributes({ runner: "local", password: "hunter2" });
    span.end("error", "failed with authorization: bearer abcdefgh12345678");
    span.setAttributes({ late: true });
    span.end("ok");
    assert.equal(sink.spans.length, 1);
    assert.deepEqual(sink.spans[0]?.attributes, { runner: "local", password: "[REDACTED:field]" });
    assert.equal(sink.spans[0]?.status, "error");
    assert.equal(
      sink.spans[0]?.message,
      "failed with authorization: bearer [REDACTED:authorization]",
    );
  });

  it("replaces identifiers the specification forbids and survives a failing sink", () => {
    const tracer = createTracer({
      now: () => new Date(0),
      ids: { traceId: () => "0".repeat(32), spanId: () => "not-hex" },
      sink: {
        add: () => {
          throw new Error("sink failure");
        },
        flush: () => Promise.resolve(),
      },
    });
    const span = tracer.startSpan("job");
    assert.ok(parseTraceparent(formatTraceparent(span.context)));
    span.end();
  });

  it("generates well-formed identifiers from the random source", () => {
    const ids = randomIdSource();
    assert.match(ids.traceId(), /^[0-9a-f]{32}$/u);
    assert.match(ids.spanId(), /^[0-9a-f]{16}$/u);
  });
});

describe("noopTracer", () => {
  it("propagates the parent context and records nothing", () => {
    const parent = parseTraceparent(`00-${TRACE}-${SPAN}-01`);
    assert.ok(parent);
    const span = noopTracer.startSpan("job", { parent });
    span.setAttributes({ a: 1 });
    span.end();
    assert.deepEqual(span.context, parent);
    assert.equal(noopTracer.startSpan("job").context.sampled, false);
  });
});

describe("OTLP traces", () => {
  it("encodes spans with hexadecimal ids, integer enums and nanosecond strings", async () => {
    const { clock, sink, tracer } = setup();
    const root = tracer.startSpan("job");
    const child = tracer.startSpan("git.merge", { parent: root.context, attributes: { n: 1 } });
    clock.advance(2);
    child.end("error", "conflict");
    root.end();
    const body = encodeOtlpTraces(sink.spans, { "service.name": "hail" }) as {
      resourceSpans: { scopeSpans: { spans: unknown[] }[] }[];
    };
    assert.deepEqual(body.resourceSpans[0]?.scopeSpans[0]?.spans, [
      {
        traceId: root.context.traceId,
        spanId: child.context.spanId,
        name: "git.merge",
        kind: 1,
        startTimeUnixNano: "1767225600000000000",
        endTimeUnixNano: "1767225600002000000",
        attributes: [{ key: "n", value: { intValue: "1" } }],
        parentSpanId: root.context.spanId,
        status: { code: 2, message: "conflict" },
      },
      {
        traceId: root.context.traceId,
        spanId: root.context.spanId,
        name: "job",
        kind: 1,
        startTimeUnixNano: "1767225600000000000",
        endTimeUnixNano: "1767225600002000000",
        attributes: [],
      },
    ]);

    const { deps, http } = otlpDeps();
    const exporter = createOtlpSpanSink(deps, {
      target: { url: "http://collector.invalid:4318/v1/traces" },
      resource: { "service.name": "hail" },
    });
    await exporter.flush();
    assert.equal(http.requests.length, 0);
    for (const span of sink.spans) exporter.add(span);
    await exporter.flush();
    await exporter.flush();
    assert.equal(http.requests.length, 1);
    assert.deepEqual(http.requests[0]?.body, body);
  });
});
