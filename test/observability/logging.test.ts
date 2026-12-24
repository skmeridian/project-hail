import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { rotatingFileSink } from "../../src/observability/logFile.js";
import {
  createLogger,
  flushSinks,
  formatJsonLine,
  INVALID_EVENT_NAME,
  jsonLineSink,
  levelOf,
  REDACTED_FIELD,
  redactFields,
} from "../../src/observability/logging.js";
import type { LogRecord } from "../../src/observability/logging.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogFiles, MemorySink } from "./fakes.js";

// Built at run time so no credential-shaped literal sits in the repository.
const FAKE_TOKEN = `ghp_${"a1B2".repeat(9)}`;

function setup(minLevel?: "debug" | "info" | "warn" | "error") {
  const clock = new FakeClock();
  const sink = new MemorySink();
  const log = createLogger({
    sinks: [sink],
    now: () => clock.now(),
    base: { role: "worker" },
    ...(minLevel === undefined ? {} : { minLevel }),
  });
  return { clock, sink, log };
}

describe("createLogger", () => {
  it("stamps, levels and merges base, child and call fields", () => {
    const { sink, log } = setup();
    log.child({ job_id: "j1", kind: "run.fixer" }).event("job.done", { duration_ms: 1200 });
    assert.deepEqual(sink.records, [
      {
        ts: new Date("2026-01-01T00:00:00.000Z"),
        level: "info",
        event: "job.done",
        fields: { role: "worker", job_id: "j1", kind: "run.fixer", duration_ms: 1200 },
      },
    ]);
  });

  it("redacts secret-shaped text and credential-named fields before any sink sees them", () => {
    const { sink, log } = setup();
    log.event("forge.request", {
      note: `sent ${FAKE_TOKEN} upstream`,
      api_key: "short",
      nested: { password: "hunter2", list: [`x ${FAKE_TOKEN}`] },
      at: new Date("2026-02-03T04:05:06.000Z"),
      missing: undefined,
    });
    const text = JSON.stringify(sink.records);
    assert.ok(!text.includes(FAKE_TOKEN));
    assert.ok(!text.includes("hunter2"));
    assert.deepEqual(sink.records[0]?.fields, {
      role: "worker",
      note: "sent [REDACTED:token] upstream",
      api_key: REDACTED_FIELD,
      nested: { password: REDACTED_FIELD, list: ["x [REDACTED:token]"] },
      at: "2026-02-03T04:05:06.000Z",
    });
  });

  it("derives the level from the event name unless a level field is given", () => {
    assert.equal(levelOf("job.failed", {}), "error");
    assert.equal(levelOf("gate.blocked", {}), "warn");
    assert.equal(levelOf("job.done", {}), "info");
    assert.equal(levelOf("job.done", { level: "debug" }), "debug");
    assert.equal(levelOf("job.failed", { level: "loud" }), "error");
  });

  it("drops records below the minimum level", () => {
    const { sink, log } = setup("warn");
    log.event("job.done");
    log.event("gate.blocked");
    log.event("job.failed");
    assert.deepEqual(
      sink.records.map((record) => record.event),
      ["gate.blocked", "job.failed"],
    );
  });

  it("reports a name that is not dotted lowercase instead of inventing an event", () => {
    const { sink, log } = setup();
    log.event("Job Done!", { n: 1 });
    assert.equal(sink.records[0]?.event, INVALID_EVENT_NAME);
    assert.equal(sink.records[0]?.level, "warn");
    assert.deepEqual(sink.records[0]?.fields, {
      role: "worker",
      n: 1,
      original_event: "Job Done!",
    });
  });

  it("keeps logging to the other sinks when one throws", () => {
    const clock = new FakeClock();
    const good = new MemorySink();
    const log = createLogger({
      now: () => clock.now(),
      sinks: [
        {
          write: () => {
            throw new Error("disk full");
          },
          flush: () => Promise.reject(new Error("still full")),
        },
        good,
      ],
    });
    log.event("job.done");
    assert.equal(good.records.length, 1);
  });

  it("flushes every sink and never rejects", async () => {
    const good = new MemorySink();
    await flushSinks([
      { write: () => undefined, flush: () => Promise.reject(new Error("down")) },
      good,
    ]);
    assert.equal(good.flushes, 1);
  });
});

describe("redactFields", () => {
  it("replaces non-finite numbers and invalid dates with null and bounds nesting", () => {
    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 10; i += 1) deep = { deeper: deep };
    const out = redactFields({
      nan: Number.NaN,
      bad: new Date("nope"),
      deep: deep as never,
      token_count: 5,
      has_token: true,
    });
    assert.equal(out["nan"], null);
    assert.equal(out["bad"], null);
    assert.equal(out["token_count"], 5);
    assert.equal(out["has_token"], true);
    assert.ok(JSON.stringify(out["deep"]).includes("[truncated]"));
  });
});

describe("formatJsonLine", () => {
  const record: LogRecord = {
    ts: new Date("2026-01-01T00:00:00.000Z"),
    level: "info",
    event: "job.done",
    fields: { kind: "push", text: "two\nlines", ts: "caller", event: "caller", level: "debug" },
  };

  it("writes one line with ts, level and event first and protects those keys", () => {
    const line = formatJsonLine(record);
    assert.ok(!line.includes("\n"));
    assert.equal(
      line,
      '{"ts":"2026-01-01T00:00:00.000Z","level":"info","event":"job.done","kind":"push","text":"two\\nlines","field_ts":"caller","field_event":"caller"}',
    );
  });

  it("is what the JSON line sink writes", () => {
    const lines: string[] = [];
    jsonLineSink((line) => lines.push(line)).write(record);
    assert.deepEqual(lines, [formatJsonLine(record)]);
  });
});

describe("rotatingFileSink", () => {
  const recordOf = (n: number): LogRecord => ({
    ts: new Date("2026-01-01T00:00:00.000Z"),
    level: "info",
    event: "job.done",
    fields: { n },
  });
  const lineBytes = Buffer.byteLength(`${formatJsonLine(recordOf(0))}\n`);

  it("rotates by size and keeps at most maxFiles old files", () => {
    const fs = new MemoryLogFiles();
    const sink = rotatingFileSink({ fs, path: "hail.log", maxBytes: lineBytes * 2, maxFiles: 2 });
    for (let n = 0; n < 9; n += 1) sink.write(recordOf(n));
    assert.deepEqual([...fs.files.keys()].sort(), ["hail.log", "hail.log.1", "hail.log.2"]);
    const numbers = (path: string): number[] =>
      (fs.files.get(path) ?? "")
        .trimEnd()
        .split("\n")
        .map((line) => (JSON.parse(line) as { n: number }).n);
    assert.deepEqual(numbers("hail.log"), [8]);
    assert.deepEqual(numbers("hail.log.1"), [6, 7]);
    assert.deepEqual(numbers("hail.log.2"), [4, 5]);
  });

  it("counts what is already in the file when it starts", () => {
    const fs = new MemoryLogFiles();
    fs.files.set("hail.log", "x".repeat(lineBytes * 2));
    rotatingFileSink({ fs, path: "hail.log", maxBytes: lineBytes * 2, maxFiles: 1 }).write(
      recordOf(1),
    );
    assert.equal(fs.files.get("hail.log.1"), "x".repeat(lineBytes * 2));
    assert.equal(fs.size("hail.log"), lineBytes);
  });

  it("keeps no old file when maxFiles is 0", () => {
    const fs = new MemoryLogFiles();
    const sink = rotatingFileSink({ fs, path: "hail.log", maxBytes: lineBytes, maxFiles: 0 });
    sink.write(recordOf(1));
    sink.write(recordOf(2));
    assert.deepEqual([...fs.files.keys()], ["hail.log"]);
    assert.equal(fs.size("hail.log"), lineBytes);
  });

  it("never drops a line when rotation fails, and rotates once it can", () => {
    const fs = new MemoryLogFiles();
    const sink = rotatingFileSink({ fs, path: "hail.log", maxBytes: lineBytes, maxFiles: 1 });
    sink.write(recordOf(1));
    fs.failRename = true;
    sink.write(recordOf(2));
    assert.equal(fs.size("hail.log"), lineBytes * 2);
    fs.failRename = false;
    sink.write(recordOf(3));
    assert.equal(fs.size("hail.log.1"), lineBytes * 2);
    assert.equal(fs.size("hail.log"), lineBytes);
  });
});
