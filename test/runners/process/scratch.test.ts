import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BoundedText } from "../../../src/runners/process/boundedText.js";
import { RunObserver } from "../../../src/runners/process/runObserver.js";
import { insideScratch } from "../../../src/runners/process/scratchFs.js";

describe("insideScratch", () => {
  it("resolves a relative path strictly inside the scratch directory", () => {
    assert.equal(insideScratch("/work/s", "a/b.json", "linux"), "/work/s/a/b.json");
    assert.equal(insideScratch("C:\\work\\s", "a\\b.json", "win32"), "C:\\work\\s\\a\\b.json");
  });

  it("refuses absolute paths, escapes and the directory itself", () => {
    for (const bad of ["", ".", "..", "../x", "a/../../x", "/etc/widget", "a\0b"]) {
      assert.equal(insideScratch("/work/s", bad, "linux"), null, JSON.stringify(bad));
    }
    for (const bad of ["..\\x", "C:\\other", "\\\\server\\share\\x", "D:x"]) {
      assert.equal(insideScratch("C:\\work\\s", bad, "win32"), null, bad);
    }
  });
});

describe("BoundedText", () => {
  it("keeps the tail within its budget", () => {
    const text = new BoundedText(13);
    for (const line of ["first", "second", "third"]) text.push(line);
    assert.equal(text.text(), "second\nthird");
    assert.equal(text.truncated, true);
  });

  it("cuts a single line that is larger than the budget", () => {
    const text = new BoundedText(4);
    text.push("abcdefgh");
    assert.equal(text.text(), "efgh");
  });
});

describe("RunObserver usage", () => {
  it("sums per-step usage events field by field", () => {
    const observer = new RunObserver({ transcript: null });
    observer.handle([
      { kind: "usage", inputTokens: 100, outputTokens: 10, costUsd: 0.01 },
      { kind: "usage", inputTokens: 250, costUsd: 0.02 },
    ]);
    assert.deepEqual(observer.usage(0, 0), {
      inputTokens: 350,
      outputTokens: 10,
      costUsd: 0.03,
      estimated: false,
    });
  });

  it("takes a run total returned with the result over the summed events", () => {
    const observer = new RunObserver({ transcript: null });
    observer.handle([{ kind: "usage", inputTokens: 100, outputTokens: 10 }]);
    observer.addReport({ inputTokens: 400 });
    assert.deepEqual(observer.usage(0, 0), {
      inputTokens: 400,
      outputTokens: 10,
      estimated: false,
    });
  });

  it("estimates what was not reported and says so", () => {
    const observer = new RunObserver({ transcript: null });
    observer.handle([
      { kind: "usage", inputTokens: 100 },
      { kind: "text", text: "x".repeat(40) },
    ]);
    assert.deepEqual(observer.usage(4_000, 999), {
      inputTokens: 100,
      outputTokens: 10,
      estimated: true,
    });
  });

  it("signals the final answer once and stops reacting after settle", () => {
    let finals = 0;
    let loops = 0;
    const observer = new RunObserver({
      transcript: null,
      loop: { maxRepeatedOutput: 2 },
      onFinal: () => (finals += 1),
      onLoop: () => (loops += 1),
    });
    observer.handle([
      { kind: "final", text: "a" },
      { kind: "final", text: "a" },
    ]);
    observer.settle();
    observer.handle([
      { kind: "text", text: "same" },
      { kind: "text", text: "same" },
    ]);
    assert.equal(finals, 1);
    assert.equal(loops, 0);
    assert.equal(observer.finalSeen, true);
  });
});
