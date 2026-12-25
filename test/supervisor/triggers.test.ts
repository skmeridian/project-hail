import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  fileVersionSource,
  hasReloadSignal,
  nodeTextFileReader,
  requestTrigger,
  signalTrigger,
  versionFileTrigger,
  versionOf,
} from "../../src/supervisor/triggers.js";
import type { TextFileReader } from "../../src/supervisor/triggers.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryReloadRequestStore } from "./memoryStores.js";

/** A signal source the test raises by hand. */
class FakeSignals {
  private readonly listeners = new Map<string, Set<() => void>>();
  on(signal: string, listener: () => void): void {
    const set = this.listeners.get(signal) ?? new Set();
    set.add(listener);
    this.listeners.set(signal, set);
  }
  off(signal: string, listener: () => void): void {
    this.listeners.get(signal)?.delete(listener);
  }
  raise(signal: string): void {
    for (const listener of this.listeners.get(signal) ?? []) listener();
  }
  count(signal: string): number {
    return this.listeners.get(signal)?.size ?? 0;
  }
}

/** A file whose content the test sets. */
class FakeFile implements TextFileReader {
  content: string | null = null;
  read(): Promise<string | null> {
    return Promise.resolve(this.content);
  }
}

describe("signal trigger", () => {
  it("turns any number of signals between polls into one demand", async () => {
    const signals = new FakeSignals();
    const trigger = signalTrigger(signals);
    assert.equal(await trigger.poll(), null);
    signals.raise("SIGHUP");
    signals.raise("SIGHUP");
    assert.deepEqual(await trigger.poll(), { source: "signal" });
    assert.equal(await trigger.poll(), null);
  });

  it("ignores other signals and removes its listener on close", async () => {
    const signals = new FakeSignals();
    const trigger = signalTrigger(signals, "SIGUSR2");
    signals.raise("SIGHUP");
    assert.equal(await trigger.poll(), null);
    assert.equal(signals.count("SIGUSR2"), 1);
    trigger.close?.();
    assert.equal(signals.count("SIGUSR2"), 0);
  });

  it("is offered only where the platform has such a signal", () => {
    assert.equal(hasReloadSignal("linux"), true);
    assert.equal(hasReloadSignal("darwin"), true);
    assert.equal(hasReloadSignal("win32"), false);
  });
});

describe("version file trigger", () => {
  it("does not fire for what is there at the first poll", async () => {
    const file = new FakeFile();
    file.content = "1.0.0\n";
    const trigger = versionFileTrigger(file, "VERSION");
    assert.equal(await trigger.poll(), null);
    assert.equal(await trigger.poll(), null);
  });

  it("fires once per new content", async () => {
    const file = new FakeFile();
    file.content = "1.0.0\n";
    const trigger = versionFileTrigger(file, "VERSION");
    await trigger.poll();
    file.content = "1.1.0\n";
    assert.deepEqual(await trigger.poll(), { source: "version-file" });
    assert.equal(await trigger.poll(), null, "a rejected build is not retried in a loop");
  });

  it("ignores line-ending and whitespace changes (CRLF-safe)", async () => {
    const file = new FakeFile();
    file.content = "1.0.0\n";
    const trigger = versionFileTrigger(file, "VERSION");
    await trigger.poll();
    file.content = "1.0.0\r\n";
    assert.equal(await trigger.poll(), null);
    file.content = "  1.0.0  ";
    assert.equal(await trigger.poll(), null);
  });

  it("never fires on a missing or empty file, and fires when a version appears", async () => {
    const file = new FakeFile();
    const trigger = versionFileTrigger(file, "VERSION");
    assert.equal(await trigger.poll(), null);
    file.content = "   \r\n";
    assert.equal(await trigger.poll(), null);
    file.content = "2.0.0";
    assert.deepEqual(await trigger.poll(), { source: "version-file" });
    file.content = null;
    assert.equal(await trigger.poll(), null, "a deleted file is not a new build");
    file.content = "2.0.0";
    assert.equal(await trigger.poll(), null);
  });
});

describe("request trigger", () => {
  it("turns all pending rows into one demand and answers each of them", async () => {
    const reloads = new MemoryReloadRequestStore(new FakeClock());
    const trigger = requestTrigger(reloads, "main");
    assert.equal(await trigger.poll(), null);
    const first = await reloads.request({ supervisor: "main", requestedBy: "alice" });
    const second = await reloads.request({ supervisor: "main", requestedBy: "bob" });
    const other = await reloads.request({ supervisor: "elsewhere", requestedBy: "alice" });

    const demand = await trigger.poll();
    assert.deepEqual(demand, { source: "request", requestIds: [first.id, second.id] });
    assert.ok(demand !== null);
    // Until settled the rows stay pending, so a crash mid-reload loses no request.
    assert.deepEqual(await trigger.poll(), demand);

    await trigger.settle?.(demand, { outcome: "rejected", generationId: "9", detail: "why" });
    assert.equal(await trigger.poll(), null);
    assert.equal((await reloads.get(first.id))?.outcome, "rejected");
    assert.equal((await reloads.get(second.id))?.detail, "why");
    assert.equal((await reloads.get(other.id))?.outcome, null);
  });
});

describe("version source and file reader", () => {
  it("versionOf trims and treats empty as absent", () => {
    assert.equal(versionOf("1.2.3\r\n"), "1.2.3");
    assert.equal(versionOf(" \n"), null);
    assert.equal(versionOf(null), null);
  });

  it("refuses to name a version when the file is missing or empty", async () => {
    const file = new FakeFile();
    const source = fileVersionSource(file, "VERSION");
    await assert.rejects(source);
    file.content = "\r\n";
    await assert.rejects(source);
    file.content = "3.1.4\r\n";
    assert.equal(await source(), "3.1.4");
  });

  it("the real reader returns content, and null for a missing file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hail-supervisor-test-"));
    try {
      const path = join(dir, "VERSION");
      assert.equal(await nodeTextFileReader.read(path), null);
      await writeFile(path, "1.0.0\r\n");
      assert.equal(await nodeTextFileReader.read(path), "1.0.0\r\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
