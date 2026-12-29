// Generation and marker checks: a reused path or process id is never mistaken
// for the registered resource, and an intent is found by its marker.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import type { ProcessControl, ProcessIdentity } from "../../src/core/processRemover.js";
import { processRemover } from "../../src/core/processRemover.js";
import {
  fileGeneration,
  pathRemovers,
  releaseResource,
  withTempDir,
} from "../../src/core/resourceTracking.js";
import type { OwnerRef, ResourceRecord } from "../../src/core/resources.js";
import { RESOURCE_MARKER_FILE } from "../../src/core/resources.js";
import { MemoryResourceStore } from "../fakes/resourceStore.js";
import { exists, useTempRoot, writeFile } from "../util/fsRemove.support.js";

const HOST = "worker-a";
const JOB: OwnerRef = { kind: "job", id: "41", lease: "1" };

describe("path generations", () => {
  const temp = useTempRoot("generation");
  const setup = (root: string) => {
    const store = new MemoryResourceStore();
    return { store, deps: { store, removers: pathRemovers([root], HOST) } };
  };

  it("stamps a tracked directory with the generation it registered", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    await withTempDir(deps, { root, host: HOST, owner: JOB }, async (dir) => {
      const row = (await store.list())[0];
      assert.match(row?.generation ?? "", /^[0-9a-f-]{36}$/u);
      assert.equal(
        await fs.readFile(path.join(dir, RESOURCE_MARKER_FILE), "utf8"),
        row?.generation,
      );
    });
    assert.deepEqual(await fs.readdir(root), []);
    await fs.rmdir(root);
  });

  it("leaves a directory that was reused by something else and closes the row", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const locator = path.join(root, "ws");
    const row = await store.register({
      kind: "workspace",
      locator,
      host: HOST,
      owner: JOB,
      generation: "generation-one",
    });
    // The registered directory is long gone; another one now lives at the path.
    await writeFile(path.join(locator, "someone-elses-work.txt"), 10);
    await fs.writeFile(path.join(locator, RESOURCE_MARKER_FILE), "generation-two");

    const result = await releaseResource(deps, row.id);

    assert.equal(result.status, "released");
    assert.equal(await exists(path.join(locator, "someone-elses-work.txt")), true);
    assert.match((await store.get(row.id))?.error ?? "", /generation mismatch/u);
    await fs.rm(locator, { recursive: true });
    await fs.rmdir(root);
  });

  it("leaves an unmarked directory that has content, but removes an unmarked empty one", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const register = (name: string) =>
      store.register({
        kind: "workspace",
        locator: path.join(root, name),
        host: HOST,
        owner: JOB,
        generation: "g",
      });
    const reused = await register("reused");
    const halfMade = await register("half-made");
    await writeFile(path.join(reused.locator, "data"), 5);
    await fs.mkdir(halfMade.locator); // creator died between mkdir and the marker

    await releaseResource(deps, reused.id);
    await releaseResource(deps, halfMade.id);

    assert.equal(await exists(path.join(reused.locator, "data")), true);
    assert.equal(await exists(halfMade.locator), false);
    await fs.rm(reused.locator, { recursive: true });
    await fs.rmdir(root);
  });

  it("removes the directory when the generation matches", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const locator = path.join(root, "ws");
    const row = await store.register({
      kind: "workspace",
      locator,
      host: HOST,
      owner: JOB,
      generation: "g1",
    });
    await writeFile(path.join(locator, "data"), 50);
    await fs.writeFile(path.join(locator, RESOURCE_MARKER_FILE), "g1\n");
    assert.equal((await releaseResource(deps, row.id)).status, "released");
    assert.equal(await exists(locator), false);
    await fs.rmdir(root);
  });

  it("does not remove a file that replaced the registered one", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const locator = path.join(root, "askpass-helper");
    await writeFile(locator, 10);
    const registered = await fileGeneration(locator);
    const mine = await store.register({
      kind: "credential-file",
      locator,
      host: HOST,
      owner: JOB,
      generation: registered,
    });
    assert.equal((await releaseResource(deps, mine.id)).status, "released");
    assert.equal(await exists(locator), false, "the matching file is removed");

    const stale = await store.register({
      kind: "credential-file",
      locator,
      host: HOST,
      owner: JOB,
      generation: "1:1",
    });
    await writeFile(locator, 20); // a newer job's file at the same path
    await releaseResource(deps, stale.id);
    assert.equal(await exists(locator), true);
    await fs.rm(locator);
    await fs.rmdir(root);
  });

  it("finds the directory of an intent by its marker when no locator was ever attached", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const intent = await store.registerIntent({
      kind: "workspace",
      host: HOST,
      owner: JOB,
      marker: "run-7f3a",
    });
    assert.equal(intent.locator, "");
    const created = path.join(root, "octo-org", "ws-made-then-crashed");
    await writeFile(path.join(created, "data"), 300);
    await fs.writeFile(path.join(created, RESOURCE_MARKER_FILE), "run-7f3a");
    const bystander = path.join(root, "octo-org", "ws-other");
    await writeFile(path.join(bystander, "data"), 5);
    await fs.writeFile(path.join(bystander, RESOURCE_MARKER_FILE), "run-other");

    const result = await releaseResource(deps, intent.id);

    assert.equal(result.status, "released");
    assert.equal(await exists(created), false);
    assert.equal(await exists(bystander), true);
    await fs.rm(path.join(root, "octo-org"), { recursive: true });
    await fs.rmdir(root);
  });
});

describe("processRemover", () => {
  class FakeProcesses implements ProcessControl {
    readonly live = new Map<number, { generation: string; marker?: string }>();
    readonly killed: number[] = [];
    /** The operating system refuses to end the process. */
    unkillable = false;
    inspect(pid: number): Promise<ProcessIdentity | null> {
      const found = this.live.get(pid);
      return Promise.resolve(found === undefined ? null : { pid, generation: found.generation });
    }
    findByMarker(marker: string): Promise<ProcessIdentity[]> {
      return Promise.resolve(
        [...this.live]
          .filter(([, process]) => process.marker === marker)
          .map(([pid, process]) => ({ pid, generation: process.generation })),
      );
    }
    killTree(pid: number): Promise<void> {
      this.killed.push(pid);
      if (!this.unkillable) this.live.delete(pid);
      return Promise.resolve();
    }
  }
  const row = (overrides: Partial<ResourceRecord>): ResourceRecord =>
    ({ kind: "process", locator: "4242", host: HOST, owner: JOB, ...overrides }) as ResourceRecord;

  it("kills the process when pid and generation both match", async () => {
    const processes = new FakeProcesses();
    processes.live.set(4242, { generation: "started-100" });
    const outcome = await processRemover(processes)(row({ generation: "started-100" }));
    assert.deepEqual(outcome, { removed: true, note: "killed" });
    assert.deepEqual(processes.killed, [4242]);
  });

  it("reports a process that survived the kill as not removed, by pid and by marker", async () => {
    const processes = new FakeProcesses();
    processes.unkillable = true;
    processes.live.set(4242, { generation: "started-100", marker: "run-7f3a" });
    const remove = processRemover(processes);
    for (const overrides of [{ generation: "started-100" }, { locator: "", marker: "run-7f3a" }]) {
      const outcome = await remove(row(overrides));
      assert.equal(outcome.removed, false);
      assert.match(outcome.removed ? "" : outcome.error, /still running/u);
    }
  });

  it("never kills a different process that reused the pid", async () => {
    const processes = new FakeProcesses();
    processes.live.set(4242, { generation: "started-999" });
    const outcome = await processRemover(processes)(row({ generation: "started-100" }));
    assert.equal(outcome.removed, true);
    assert.match(outcome.removed ? (outcome.note ?? "") : "", /reused/u);
    assert.deepEqual(processes.killed, []);
  });

  it("never kills on a pid alone", async () => {
    const processes = new FakeProcesses();
    processes.live.set(4242, { generation: "started-100" });
    const outcome = await processRemover(processes)(row({}));
    assert.equal(outcome.removed, true);
    assert.deepEqual(processes.killed, []);
  });

  it("treats a legacy process row without metadata as having no directories", async () => {
    const processes = new FakeProcesses();
    const outcome = await processRemover(processes)(
      row({ locator: "", marker: "run-7f3a", meta: undefined as never }),
    );
    assert.deepEqual(outcome, { removed: true, note: "no such process" });
  });

  it("finds a child by its marker when its creator died before recording the pid", async () => {
    const processes = new FakeProcesses();
    processes.live.set(700, { generation: "a", marker: "run-7f3a" });
    processes.live.set(701, { generation: "b", marker: "run-7f3a" });
    processes.live.set(702, { generation: "c", marker: "run-other" });
    const outcome = await processRemover(processes)(row({ locator: "", marker: "run-7f3a" }));
    assert.equal(outcome.removed, true);
    assert.deepEqual(processes.killed, [700, 701]);
  });

  it("searches by marker when the recorded process is already gone", async () => {
    const processes = new FakeProcesses();
    processes.live.set(700, { generation: "a", marker: "run-7f3a" });
    const outcome = await processRemover(processes)(
      row({ locator: "4242", generation: "started-100", marker: "run-7f3a" }),
    );
    assert.equal(outcome.removed, true);
    assert.deepEqual(processes.killed, [700]);
  });

  it("treats a missing process as already removed, and rejects a locator that is not a pid", async () => {
    const processes = new FakeProcesses();
    const remover = processRemover(processes);
    assert.deepEqual(await remover(row({ generation: "x" })), {
      removed: true,
      note: "no such process",
    });
    assert.equal((await remover(row({ locator: "abc", generation: "x" }))).removed, false);
    assert.deepEqual(await remover(row({ locator: "", marker: "never-spawned" })), {
      removed: true,
      note: "no such process",
    });
  });
});
