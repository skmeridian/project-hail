import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { KeyedLock } from "../../src/workspace/lock.js";
import { resolveWorkRoot } from "../../src/workspace/paths.js";
import { pathExists } from "../../src/workspace/remove.js";
import { DependencyStore } from "../../src/workspace/store.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { TempRoot } from "./support/harness.js";
import { makeTempRoot, memoryAdvisory, MemoryTracker, systemClock } from "./support/harness.js";

describe("DependencyStore", () => {
  let root: TempRoot;
  before(async () => {
    root = await makeTempRoot();
  });
  after(async () => {
    await root.dispose();
  });

  it("registers a store before creating it, reuses it, and removes it when over its limit", async () => {
    const workRoot = path.join(root.dir, "work");
    const hostRoot = path.join(root.dir, "work-host");
    await mkdir(workRoot);
    await mkdir(hostRoot);
    const tracker = new MemoryTracker();
    let existedAtRegistration: boolean | undefined;
    tracker.onRegister = async (resource) => {
      existedAtRegistration = await pathExists(resource.locator);
    };
    const store = new DependencyStore({
      layout: await resolveWorkRoot(workRoot, hostRoot),
      lock: new KeyedLock(memoryAdvisory()),
      tracker,
      clock: systemClock,
      log: new MemoryLogger(),
      host: "host-a",
      ttlMs: 60_000,
      maxBytesPerStore: 1_000,
    });

    const data = await store.use("widget-pm");
    assert.equal(existedAtRegistration, false);
    assert.equal(data, store.dataPath("widget-pm"));
    assert.equal(tracker.active().length, 1);
    assert.equal(tracker.active()[0]?.kind, "cache");
    const firstExpiry = tracker.active()[0]?.expiresAt?.getTime() ?? 0;

    await writeFile(path.join(data, "package.bin"), Buffer.alloc(500));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await store.use("widget-pm"), data);
    assert.equal(tracker.records.size, 1);
    assert.ok((tracker.active()[0]?.expiresAt?.getTime() ?? 0) > firstExpiry);
    assert.equal(await store.enforce(), 0); // within the limit: kept
    assert.equal(await pathExists(path.join(data, "package.bin")), true);

    await writeFile(path.join(data, "big.bin"), Buffer.alloc(2_000));
    // Something the ledger never knew about is removed as well.
    await mkdir(path.join(workRoot, "deps", "stray"));
    assert.ok((await store.enforce()) >= 2_500);
    assert.deepEqual(await readdir(path.join(workRoot, "deps")), []);
    assert.deepEqual(tracker.active(), []);

    // The next job simply gets a fresh, registered store.
    assert.equal(await pathExists(await store.use("widget-pm")), true);
    assert.equal(tracker.active().length, 1);
  });
});
