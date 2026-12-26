import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createLogger } from "../../src/core/log.js";
import {
  BoundedBuffer,
  otlpUrl,
  sendOtlp,
  toAnyValue,
  unixNanos,
} from "../../src/observability/otlp.js";
import {
  createOtlpLogSink,
  encodeOtlpLogs,
  parseLogLine,
} from "../../src/observability/otlpLogs.js";
import {
  createOtlpMetricsExporter,
  encodeOtlpMetrics,
} from "../../src/observability/otlpMetrics.js";
import { otlpDeps } from "./fakes.js";
import { testRegistry } from "./support.js";

const RESOURCE = { "service.name": "hail", "service.instance.id": "worker-a" };
const TARGET = { url: "http://collector.invalid:4318/v1/metrics" };

describe("OTLP JSON helpers", () => {
  it("builds signal URLs and nanosecond strings", () => {
    assert.equal(
      otlpUrl("http://collector.invalid:4318/", "logs"),
      "http://collector.invalid:4318/v1/logs",
    );
    assert.equal(
      otlpUrl("http://collector.invalid:4318", "traces"),
      "http://collector.invalid:4318/v1/traces",
    );
    assert.equal(unixNanos(new Date("2026-01-01T00:00:00.123Z")), "1767225600123000000");
  });

  it("maps JSON values to AnyValue with 64-bit integers as strings", () => {
    assert.deepEqual(toAnyValue("x"), { stringValue: "x" });
    assert.deepEqual(toAnyValue(true), { boolValue: true });
    assert.deepEqual(toAnyValue(42), { intValue: "42" });
    assert.deepEqual(toAnyValue(1.5), { doubleValue: 1.5 });
    assert.deepEqual(toAnyValue(null), { stringValue: "" });
    assert.deepEqual(toAnyValue(["a", 1]), {
      arrayValue: { values: [{ stringValue: "a" }, { intValue: "1" }] },
    });
    assert.deepEqual(toAnyValue({ k: "v" }), {
      kvlistValue: { values: [{ key: "k", value: { stringValue: "v" } }] },
    });
  });

  it("bounds a buffer by dropping the oldest item", () => {
    const buffer = new BoundedBuffer<number>(2);
    [1, 2, 3].forEach((n) => {
      buffer.add(n);
    });
    assert.deepEqual(buffer.take(), [2, 3]);
    assert.equal(buffer.dropped, 1);
    assert.deepEqual(buffer.take(), []);
  });
});

describe("encodeOtlpMetrics", () => {
  it("encodes sums, gauges and explicit-bucket histograms", () => {
    const { registry, clock } = testRegistry();
    registry.inc("hail_things_total", { kind: "push", outcome: "" }, 3);
    registry.set("hail_depth", 2, { kind: "push" });
    for (const value of [0.5, 3, 60])
      registry.observe("hail_wait_seconds", value, { kind: "push" });
    clock.advance(1000);
    const start = "1767225600000000000";
    const time = "1767225601000000000";
    const kind = [{ key: "kind", value: { stringValue: "push" } }];
    assert.deepEqual(encodeOtlpMetrics(registry.collect(), RESOURCE), {
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "hail" } },
              { key: "service.instance.id", value: { stringValue: "worker-a" } },
            ],
          },
          scopeMetrics: [
            {
              scope: { name: "hail" },
              metrics: [
                {
                  name: "hail_things_total",
                  description: "Things done.",
                  unit: "1",
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [
                      {
                        attributes: kind,
                        startTimeUnixNano: start,
                        timeUnixNano: time,
                        asDouble: 3,
                      },
                    ],
                  },
                },
                {
                  name: "hail_plain_total",
                  description: "No labels.",
                  unit: "1",
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [
                      { attributes: [], startTimeUnixNano: start, timeUnixNano: time, asDouble: 0 },
                    ],
                  },
                },
                {
                  name: "hail_depth",
                  description: "Depth.",
                  unit: "1",
                  gauge: { dataPoints: [{ attributes: kind, timeUnixNano: time, asDouble: 2 }] },
                },
                {
                  name: "hail_wait_seconds",
                  description: "Wait.",
                  unit: "s",
                  histogram: {
                    aggregationTemporality: 2,
                    dataPoints: [
                      {
                        attributes: kind,
                        startTimeUnixNano: start,
                        timeUnixNano: time,
                        count: "3",
                        sum: 63.5,
                        bucketCounts: ["1", "1", "1"],
                        explicitBounds: [1, 5],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  });
});

describe("sendOtlp", () => {
  it("posts JSON with the configured headers", async () => {
    const { deps, http } = otlpDeps();
    const target = { ...TARGET, headers: { "x-collector-auth": "value-from-environment" } };
    const result = await sendOtlp(deps, target, "metrics", { a: 1 });
    assert.deepEqual(result, { ok: true, rejected: 0 });
    assert.deepEqual(http.requests, [
      {
        url: TARGET.url,
        headers: {
          "x-collector-auth": "value-from-environment",
          "content-type": "application/json",
        },
        body: { a: 1 },
      },
    ]);
  });

  it("reports a partial success and does not retry it", async () => {
    const { deps, http, log } = otlpDeps([
      {
        status: 200,
        body: '{"partialSuccess":{"rejectedDataPoints":"3","errorMessage":"bad unit"}}',
      },
    ]);
    assert.deepEqual(await sendOtlp(deps, TARGET, "metrics", {}), { ok: true, rejected: 3 });
    assert.equal(http.requests.length, 1);
    assert.deepEqual(log.events, [
      { name: "otlp.export.rejected", fields: { signal: "metrics", rejected: 3 } },
    ]);
  });

  it("retries the retryable statuses, honouring Retry-After up to the cap", async () => {
    for (const status of [408, 429, 502, 503, 504]) {
      const { deps, http, sleeps } = otlpDeps([{ status, headers: { "retry-after": "2" } }]);
      assert.deepEqual(await sendOtlp(deps, TARGET, "metrics", {}), { ok: true, rejected: 0 });
      assert.equal(http.requests.length, 2, String(status));
      assert.deepEqual(sleeps, [2000]);
    }
    const capped = otlpDeps([{ status: 503, headers: { "retry-after": "3600" } }]);
    await sendOtlp(capped.deps, TARGET, "metrics", {});
    assert.deepEqual(capped.sleeps, [5000]);
    const dated = otlpDeps([
      { status: 503, headers: { "retry-after": "Thu, 01 Jan 2026 00:00:03 GMT" } },
    ]);
    await sendOtlp(dated.deps, TARGET, "metrics", {});
    assert.deepEqual(dated.sleeps, [3000]);
  });

  it("does not retry other failures", async () => {
    for (const status of [400, 401, 403, 404, 500]) {
      const { deps, http, sleeps, log } = otlpDeps([{ status }]);
      assert.deepEqual(await sendOtlp(deps, TARGET, "metrics", {}), {
        ...{ ok: false, status, attempts: 1 },
      });
      assert.equal(http.requests.length, 1, String(status));
      assert.deepEqual(sleeps, []);
      assert.deepEqual(log.events, [
        { name: "otlp.export.failed", fields: { signal: "metrics", status, attempts: 1 } },
      ]);
    }
  });

  it("gives up after the configured tries and never logs the URL or headers", async () => {
    const { deps, http, log, sleeps } = otlpDeps([
      "network-error",
      { status: 503 },
      { status: 503 },
    ]);
    const target = {
      url: "http://collector.invalid:4318/v1/metrics?key=private-value",
      headers: { "x-collector-auth": "private-header" },
      maxAttempts: 3,
    };
    assert.deepEqual(await sendOtlp(deps, target, "metrics", {}), {
      ...{ ok: false, status: 503, attempts: 3 },
    });
    assert.equal(http.requests.length, 3);
    assert.deepEqual(sleeps, [500, 1000]);
    const logged = JSON.stringify(log.events);
    assert.ok(!logged.includes("private-value") && !logged.includes("private-header"));
  });
});

describe("createOtlpMetricsExporter", () => {
  it("pushes the whole cumulative state on every flush and never rejects", async () => {
    const { registry } = testRegistry();
    const { deps, http } = otlpDeps([{ status: 200 }, "network-error", "network-error"]);
    const exporter = createOtlpMetricsExporter(deps, {
      reader: registry,
      target: TARGET,
      resource: RESOURCE,
    });
    registry.inc("hail_plain_total");
    await exporter.flush();
    registry.inc("hail_plain_total");
    await exporter.flush();
    assert.equal(http.requests.length, 3);
    assert.match(JSON.stringify(http.requests[2]?.body), /"asDouble":2/u);
  });
});

describe("otlpUrl", () => {
  it("takes a base URL or the full URL of the signal", () => {
    const full = "https://collector.example.test/v1/metrics";
    for (const url of ["https://collector.example.test", "https://collector.example.test/", full]) {
      assert.equal(otlpUrl(url, "metrics"), full);
    }
  });
});

describe("the metrics exporter during an outage", () => {
  it("logs the first failure and the recovery, and a refusal of samples in the same way", async () => {
    const { registry } = testRegistry();
    const partial = { status: 200, body: '{"partialSuccess":{"rejectedDataPoints":"3"}}' };
    const { deps, log } = otlpDeps([
      ...[{ status: 403 }, { status: 403 }, partial, partial],
      { status: 200 },
    ]);
    const target = { ...TARGET, headers: { "x-api-key": "invented-value" } };
    const options = { reader: registry, target, resource: RESOURCE };
    const exporter = createOtlpMetricsExporter(deps, options);
    for (let round = 0; round < 5; round += 1) await exporter.flush();
    const signal = "metrics";
    assert.deepEqual(log.events, [
      { name: "otlp.export.failed", fields: { signal, status: 403, attempts: 1 } },
      { name: "otlp.export.recovered", fields: { signal, failures: 2 } },
      { name: "otlp.export.rejected", fields: { signal, rejected: 3 } },
      { name: "otlp.export.accepted", fields: { signal, failures: 2 } },
    ]);
  });
});

describe("OTLP logs", () => {
  const LOGS_TARGET = { url: "http://collector.invalid:4318/v1/logs" };

  it("reads back a line of the core logger and refuses anything else", () => {
    assert.deepEqual(
      parseLogLine('{"ts":"2026-01-01T00:00:00.000Z","level":"warn","event":"job.retry","n":1}'),
      {
        ts: new Date("2026-01-01T00:00:00.000Z"),
        level: "warn",
        event: "job.retry",
        fields: { n: 1 },
      },
    );
    for (const line of [
      "",
      "plain text",
      "[1]",
      "null",
      '{"event":"x"}',
      '{"ts":"nope","event":"x"}',
    ]) {
      assert.equal(parseLogLine(line), null, line);
    }
  });

  it("encodes a record with severity, attributes and lifted trace ids", () => {
    const traceId = "ab".repeat(16);
    const spanId = "cd".repeat(8);
    const record = parseLogLine(
      JSON.stringify({
        ts: "2026-01-01T00:00:00.000Z",
        level: "warn",
        event: "job.retry",
        reason: "rate-limited",
        attempts: 2,
        trace_id: traceId,
        span_id: spanId,
      }),
    );
    assert.ok(record);
    const body = encodeOtlpLogs([record], RESOURCE) as {
      resourceLogs: { scopeLogs: { logRecords: unknown[] }[] }[];
    };
    assert.deepEqual(body.resourceLogs[0]?.scopeLogs[0]?.logRecords, [
      {
        timeUnixNano: "1767225600000000000",
        observedTimeUnixNano: "1767225600000000000",
        severityNumber: 13,
        severityText: "WARN",
        eventName: "job.retry",
        body: { stringValue: "job.retry" },
        attributes: [
          { key: "reason", value: { stringValue: "rate-limited" } },
          { key: "attempts", value: { intValue: "2" } },
        ],
        traceId,
        spanId,
      },
    ]);
  });

  it("is a sink of the core logger: buffers until flush, batches, and bounds the buffer", async () => {
    const { deps, http, log, clock } = otlpDeps();
    const sink = createOtlpLogSink(deps, {
      target: LOGS_TARGET,
      resource: RESOURCE,
      maxBuffered: 5,
      batchSize: 2,
    });
    const logger = createLogger({ clock, sinks: [sink] });
    for (let n = 0; n < 7; n += 1) logger.event("job.done", { n, api_key: "never-sent" });
    assert.equal(http.requests.length, 0);
    await sink.flush();
    assert.equal(sink.dropped(), 2);
    assert.equal(http.requests.length, 3);
    const sent = JSON.stringify(http.requests);
    assert.match(sent, /"key":"n","value":\{"intValue":"2"\}/u);
    assert.ok(!sent.includes('"intValue":"1"'), "the two oldest records were dropped");
    assert.ok(!sent.includes("never-sent"));
    assert.match(sent, /"severityNumber":9/u);
    await sink.flush();
    assert.equal(http.requests.length, 3);
    assert.deepEqual(log.events, []);
  });

  it("counts a line it cannot read and sends the rest", async () => {
    const { deps, http } = otlpDeps();
    const sink = createOtlpLogSink(deps, { target: LOGS_TARGET, resource: RESOURCE });
    sink.write("not a log line");
    sink.write('{"ts":"2026-01-01T00:00:00.000Z","level":"info","event":"job.done"}');
    await sink.flush();
    assert.equal(sink.dropped(), 1);
    assert.equal(http.requests.length, 1);
  });

  it("stays silent about its own failures so it cannot feed itself", async () => {
    const { deps, http, log, clock } = otlpDeps([{ status: 400 }]);
    const sink = createOtlpLogSink(deps, { target: LOGS_TARGET, resource: RESOURCE, batchSize: 1 });
    const logger = createLogger({ clock, sinks: [sink] });
    logger.event("job.done", { n: 1 });
    logger.event("job.done", { n: 2 });
    await sink.flush();
    assert.equal(http.requests.length, 1);
    assert.deepEqual(log.events, []);
  });
});
