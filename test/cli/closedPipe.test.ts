import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { watchOutput } from "../../src/cli/closedPipe.js";

const closed = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
const full = Object.assign(new Error("no space left"), { code: "ENOSPC" });

const watch = (argv: readonly string[]) => {
  const write = (_text: string, done: () => void): void => {
    done();
  };
  const stream = () => Object.assign(new EventEmitter(), { write });
  const streams = { stdout: stream(), stderr: stream() };
  const signals = new Set<() => void>();
  const output = watchOutput(argv, streams, (listener) => {
    signals.add(listener);
    return () => signals.delete(listener);
  });
  const fail = (error: Error) => streams.stdout.emit("error", error);
  return { ...output, ...streams, signals, fail };
};

describe("watchOutput", () => {
  it("ends a command that prints a list quietly when the reader is gone", () => {
    for (const argv of [
      ["decisions", "--json"],
      ["breaker", "list"],
      ["log", "7"],
      ["worker", "--help"],
      ["--help"],
      [],
    ]) {
      const output = watch(argv);
      let asked = 0;
      output.onStop(() => (asked += 1));
      output.fail(closed);
      assert.deepEqual([asked, output.logLost()], [0, false]);
      assert.throws(() => output.fail(full), full, "another error is not hidden");
    }
  });

  it("stops a command whose log broke as two interrupts do, once, whatever broke it", () => {
    for (const name of ["worker", "serve", "tick", "poll", "gc", "log 7 --follow"]) {
      for (const error of [closed, full]) {
        const output = watch(name.split(" "));
        let asked = 0;
        output.onStop(() => (asked += 1));
        for (let count = 0; count < 3; count += 1) output.fail(error);
        output.stderr.emit("error", error);
        assert.deepEqual([asked, output.logLost()], [2, true], name);
      }
    }
  });

  it("asks a listener that comes later, and none that has gone", async () => {
    const output = watch(["worker"]);
    const asked: string[] = [];
    output.onStop(() => asked.push("gone"))();
    output.fail(closed);
    output.onStop(() => asked.push("gone"))();
    output.onStop(() => asked.push("later"));
    assert.deepEqual(asked, [], "not before the caller has its way to remove it");
    await Promise.resolve();
    assert.deepEqual(asked, ["later", "later"]);
  });

  it("passes signals on until the listener is removed", () => {
    const output = watch(["worker"]);
    const remove = output.onStop(() => undefined);
    assert.equal(output.signals.size, 1);
    remove();
    assert.equal(output.signals.size, 0);
  });

  it("with a real pipe that is closed: an orderly end with exit code 1", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "hail-pipe-"));
    try {
      const record = path.join(dir, "asked.txt");
      const script = fileURLToPath(new URL("fixtures/unheard.ts", import.meta.url));
      const child = spawn(process.execPath, ["--import", "tsx", script, record], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const ended = once(child, "exit");
      await once(child.stdout, "data");
      // Nobody reads either of the two any more, as when `2>&1 | tee` ends first.
      child.stdout.destroy();
      child.stderr.destroy();
      assert.deepEqual(await ended, [1, null]);
      assert.equal(await readFile(record, "utf8"), "asked\nasked\n");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
