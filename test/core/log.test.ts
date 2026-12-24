import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLogger, fileSink, levelOf, sanitiseFields } from "../../src/core/log.js";
import { FakeClock } from "../fakes/clock.js";

function capture(): { lines: string[]; sink: { write(line: string): void } } {
  const lines: string[] = [];
  return { lines, sink: { write: (line) => lines.push(line) } };
}

function parse(line: string | undefined): Record<string, unknown> {
  assert.ok(line !== undefined);
  return JSON.parse(line) as Record<string, unknown>;
}

describe("createLogger", () => {
  it("writes one JSON document per event with ts, level and event first", () => {
    const { lines, sink } = capture();
    const log = createLogger({ clock: new FakeClock(), sinks: [sink] });
    log.event("job.done", { job_id: "7", duration_ms: 12 });
    assert.equal(
      lines[0],
      '{"ts":"2026-01-01T00:00:00.000Z","level":"info","event":"job.done","job_id":"7","duration_ms":12}',
    );
  });

  it("redacts secret-shaped text and whole values of secret-named fields", () => {
    const { lines, sink } = capture();
    const log = createLogger({ clock: new FakeClock(), sinks: [sink] });
    log.event("forge.request", {
      url: "https://hail-bot:s3cretpassw0rd@example.com/octo-org/widgets.git",
      api_token: "plain-looking-value",
      nested: { password: "another-value", note: "fine" },
      tokens_in: 1234,
    });
    const line = lines[0] ?? "";
    assert.ok(!line.includes("s3cretpassw0rd"));
    assert.ok(!line.includes("plain-looking-value"));
    assert.ok(!line.includes("another-value"));
    const parsed = parse(line);
    assert.equal(parsed["api_token"], "[REDACTED:field]");
    assert.equal(parsed["tokens_in"], 1234);
    assert.deepEqual(parsed["nested"], { password: "[REDACTED:field]", note: "fine" });
  });

  it("adds child fields to every event and lets the event override them", () => {
    const { lines, sink } = capture();
    const log = createLogger({ clock: new FakeClock(), sinks: [sink] }).child({
      worker_id: "host-a:1:g1",
      kind: "comment",
    });
    log.event("job.start", { kind: "review" });
    const parsed = parse(lines[0]);
    assert.equal(parsed["worker_id"], "host-a:1:g1");
    assert.equal(parsed["kind"], "review");
  });

  it("does not let a field overwrite ts, level or event", () => {
    const { lines, sink } = capture();
    createLogger({ clock: new FakeClock(), sinks: [sink] }).event("job.done", {
      event: "spoofed",
      level: "spoofed",
      ts: "spoofed",
    });
    const parsed = parse(lines[0]);
    assert.equal(parsed["event"], "job.done");
    assert.equal(parsed["level"], "info");
    assert.equal(parsed["ts"], "2026-01-01T00:00:00.000Z");
  });

  it("keeps logging to the other sinks when one throws, and never throws itself", () => {
    const { lines, sink } = capture();
    const broken = {
      write(): void {
        throw new Error("disk full");
      },
    };
    const log = createLogger({ clock: new FakeClock(), sinks: [broken, sink] });
    assert.doesNotThrow(() => {
      log.event("job.failed", { error: "x" });
    });
    assert.equal(lines.length, 1);
  });

  it("replaces a malformed event name and keeps it as a field", () => {
    const { lines, sink } = capture();
    createLogger({ clock: new FakeClock(), sinks: [sink] }).event("Not A Name\r\n");
    const parsed = parse(lines[0]);
    assert.equal(parsed["event"], "log.invalid-event-name");
    assert.equal(parsed["name"], "Not A Name\r\n");
  });
});

describe("levelOf", () => {
  it("derives the level from the last segment of the name", () => {
    assert.equal(levelOf("job.failed"), "error");
    assert.equal(levelOf("claim.error"), "error");
    assert.equal(levelOf("job.retry"), "warn");
    assert.equal(levelOf("job.done"), "info");
  });
});

describe("sanitiseFields", () => {
  it("turns dates into ISO strings, drops undefined and bounds depth", () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: "too deep" } } } } } } };
    const out = sanitiseFields({
      at: new Date("2026-02-03T04:05:06.000Z"),
      missing: undefined,
      deep,
    });
    assert.equal(out["at"], "2026-02-03T04:05:06.000Z");
    assert.ok(!("missing" in out));
    assert.ok(!JSON.stringify(out).includes("too deep"));
  });
});

describe("fileSink", () => {
  it("appends newline-terminated lines and creates the directory", () => {
    const root = mkdtempSync(join(tmpdir(), "hail-log-test-"));
    try {
      const path = join(root, "logs", "hail.jsonl");
      const log = createLogger({ clock: new FakeClock(), sinks: [fileSink(path)] });
      log.event("worker.start");
      log.event("worker.stop");
      const lines = readFileSync(path, "utf8").split("\n");
      assert.equal(lines.length, 3);
      assert.equal(parse(lines[1])["event"], "worker.stop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
