import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createLogger } from "../../src/core/log.js";
import { rotatingFileSink } from "../../src/observability/logFile.js";
import { nodeLogFileSystem } from "../../src/observability/node.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogFiles } from "./fakes.js";

const LINE = '{"ts":"2026-01-01T00:00:00.000Z","level":"info","event":"job.done","n":0}';
const lineOf = (n: number): string => LINE.replace('"n":0', `"n":${String(n)}`);
const LINE_BYTES = Buffer.byteLength(`${LINE}\n`);

function numbers(text: string | undefined): number[] {
  return (text ?? "")
    .trimEnd()
    .split("\n")
    .map((line) => (JSON.parse(line) as { n: number }).n);
}

describe("rotatingFileSink", () => {
  it("rotates by size and keeps at most maxFiles old files", () => {
    const fs = new MemoryLogFiles();
    const sink = rotatingFileSink({ fs, path: "hail.log", maxBytes: LINE_BYTES * 2, maxFiles: 2 });
    for (let n = 0; n < 9; n += 1) sink.write(lineOf(n));
    assert.deepEqual([...fs.files.keys()].sort(), ["hail.log", "hail.log.1", "hail.log.2"]);
    assert.deepEqual(numbers(fs.files.get("hail.log")), [8]);
    assert.deepEqual(numbers(fs.files.get("hail.log.1")), [6, 7]);
    assert.deepEqual(numbers(fs.files.get("hail.log.2")), [4, 5]);
  });

  it("counts what is already in the file when it starts", () => {
    const fs = new MemoryLogFiles();
    fs.files.set("hail.log", "x".repeat(LINE_BYTES * 2));
    rotatingFileSink({ fs, path: "hail.log", maxBytes: LINE_BYTES * 2, maxFiles: 1 }).write(LINE);
    assert.equal(fs.files.get("hail.log.1"), "x".repeat(LINE_BYTES * 2));
    assert.equal(fs.size("hail.log"), LINE_BYTES);
  });

  it("keeps no old file when maxFiles is 0", () => {
    const fs = new MemoryLogFiles();
    const sink = rotatingFileSink({ fs, path: "hail.log", maxBytes: LINE_BYTES, maxFiles: 0 });
    sink.write(lineOf(1));
    sink.write(lineOf(2));
    assert.deepEqual([...fs.files.keys()], ["hail.log"]);
    assert.deepEqual(numbers(fs.files.get("hail.log")), [2]);
  });

  it("never drops a line when rotation fails, and rotates once it can", () => {
    const fs = new MemoryLogFiles();
    const sink = rotatingFileSink({ fs, path: "hail.log", maxBytes: LINE_BYTES, maxFiles: 1 });
    sink.write(lineOf(1));
    fs.failRename = true;
    sink.write(lineOf(2));
    assert.deepEqual(numbers(fs.files.get("hail.log")), [1, 2]);
    fs.failRename = false;
    sink.write(lineOf(3));
    assert.deepEqual(numbers(fs.files.get("hail.log.1")), [1, 2]);
    assert.deepEqual(numbers(fs.files.get("hail.log")), [3]);
  });

  it("is a sink of the core logger and rotates real files", () => {
    const dir = mkdtempSync(join(tmpdir(), "hail-obs-log-"));
    try {
      const path = join(dir, "logs", "hail.log");
      const clock = new FakeClock();
      const log = createLogger({
        clock,
        sinks: [rotatingFileSink({ fs: nodeLogFileSystem(), path, maxBytes: 200, maxFiles: 1 })],
      });
      for (let n = 0; n < 6; n += 1) log.event("job.done", { n, password: "never-written" });
      assert.deepEqual(readdirSync(join(dir, "logs")).sort(), ["hail.log", "hail.log.1"]);
      const all = readFileSync(`${path}.1`, "utf8") + readFileSync(path, "utf8");
      assert.ok(!all.includes("never-written"));
      const kept = numbers(all);
      assert.deepEqual(kept, kept.slice().sort());
      assert.equal(kept.at(-1), 5);
      for (const file of [path, `${path}.1`]) {
        assert.ok(readFileSync(file).byteLength <= 200, file);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
