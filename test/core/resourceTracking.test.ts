import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { CappedFile } from "../../src/core/cappedFile.js";
import { jobDirEnv, withJobDirs } from "../../src/core/jobDirs.js";
import type { ReleaseDeps } from "../../src/core/resourceTracking.js";
import {
  pathRemovers,
  registerResource,
  releaseResource,
  withResource,
  withTempDir,
} from "../../src/core/resourceTracking.js";
import type { OwnerRef } from "../../src/core/resources.js";
import { MemoryResourceStore } from "../fakes/resourceStore.js";
import { exists, useTempRoot, writeFile } from "../util/fsRemove.support.js";

const HOST = "worker-a";
const JOB: OwnerRef = { kind: "job", id: "41", lease: "1" };

function setup(root: string): { store: MemoryResourceStore; deps: ReleaseDeps; events: string[] } {
  const store = new MemoryResourceStore();
  const events: string[] = [];
  const deps = {
    store,
    removers: pathRemovers([root], HOST),
    log: { event: (name: string) => void events.push(name) },
  };
  return { store, deps, events };
}

describe("tracked creation", () => {
  const temp = useTempRoot("tracking");

  it("registers the directory before creating it and removes it afterwards", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    let seen = "";

    const answer = await withTempDir(
      deps,
      { root, host: HOST, owner: JOB, prefix: "review" },
      async (dir) => {
        seen = dir;
        const rows = await store.list();
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.locator, dir);
        assert.equal(rows[0]?.kind, "tempdir");
        assert.deepEqual(rows[0]?.owner, JOB);
        assert.equal(path.dirname(dir), root);
        assert.match(path.basename(dir), /^review-[0-9a-f-]{36}$/u);
        await writeFile(path.join(dir, "scratch", "data.bin"), 2000);
        return 42;
      },
    );

    assert.equal(answer, 42);
    assert.equal(await exists(seen), false);
    assert.deepEqual(await store.list(), []);
    assert.ok((store.all()[0]?.sizeBytes ?? 0) >= 2000, "the ledger records what was freed");
    await fs.rmdir(root);
  });

  it("removes the directory when the work throws, and the caller sees that error", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    let seen = "";
    await assert.rejects(
      withTempDir(deps, { root, host: HOST, owner: JOB }, async (dir) => {
        seen = dir;
        await writeFile(path.join(dir, "half-written"), 10);
        throw new Error("agent crashed");
      }),
      /agent crashed/u,
    );
    assert.equal(await exists(seen), false);
    assert.deepEqual(await store.list(), []);
    await fs.rmdir(root);
  });

  it("creates nothing when the ledger refuses the registration", async () => {
    const root = await temp.dir("root");
    const { deps } = setup(root);
    const refusing = {
      ...deps,
      store: Object.assign(Object.create(deps.store) as MemoryResourceStore, {
        register: () => Promise.reject(new Error("ledger down")),
      }),
    };
    let ran = false;
    await assert.rejects(
      withTempDir(refusing, { root, host: HOST, owner: JOB }, () => {
        ran = true;
        return Promise.resolve();
      }),
      /ledger down/u,
    );
    assert.equal(ran, false);
    assert.deepEqual(await fs.readdir(root), [], "register before create: no row, no directory");
    await fs.rmdir(root);
  });

  it("releases the row when creation itself fails half way", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const locator = path.join(root, "half");
    await assert.rejects(
      withResource(
        deps,
        { kind: "workspace", locator, host: HOST, owner: JOB },
        async () => {
          await writeFile(path.join(locator, "partial"), 5);
          throw new Error("clone failed");
        },
        () => Promise.resolve("unreachable"),
      ),
      /clone failed/u,
    );
    assert.equal(await exists(locator), false);
    assert.deepEqual(await store.list(), []);
    await fs.rmdir(root);
  });

  it("keeps the row for the janitor when removal fails, without masking the result", async () => {
    const root = await temp.dir("root");
    const { store, deps, events } = setup(root);
    const failing = { ...deps, removers: { tempdir: () => Promise.reject(new Error("EBUSY")) } };
    let seen = "";
    const answer = await withTempDir(failing, { root, host: HOST, owner: JOB }, (dir) => {
      seen = dir;
      return Promise.resolve("result survives");
    });
    assert.equal(answer, "result survives");
    const row = (await store.list())[0];
    assert.equal(row?.state, "releasing");
    assert.equal(row?.attempts, 1);
    assert.equal(row?.error, "EBUSY");
    assert.deepEqual(events, ["resource.release.failed"]);
    await fs.rm(seen, { recursive: true });
    await fs.rmdir(root);
  });

  it("release is safe to call twice and never throws when the ledger is unreachable", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    const tracked = await registerResource(deps, {
      kind: "tempdir",
      locator: path.join(root, "never-created"),
      host: HOST,
      owner: JOB,
    });
    assert.deepEqual(await tracked.release(), { status: "released", bytes: 0 });
    assert.deepEqual(await tracked.release(), { status: "skipped" });

    const second = await registerResource(deps, {
      kind: "tempdir",
      locator: path.join(root, "also-never-created"),
      host: HOST,
      owner: JOB,
    });
    store.beginRelease = () => Promise.reject(new Error("connection lost"));
    assert.deepEqual(await second.release(), { status: "failed", error: "connection lost" });
    assert.equal((await store.get(second.resource.id))?.state, "active", "left for the janitor");
    await fs.rmdir(root);
  });

  it("refuses to delete a locator outside the managed roots", async () => {
    const root = await temp.dir("root");
    const outside = await temp.dir("outside");
    await writeFile(path.join(outside, "keep"), 1);
    const { store, deps } = setup(root);
    const row = await store.register({
      kind: "workspace",
      locator: outside,
      host: HOST,
      owner: JOB,
    });
    const result = await releaseResource(deps, row.id);
    assert.equal(result.status, "failed");
    assert.equal(await exists(path.join(outside, "keep")), true);
    await fs.rm(outside, { recursive: true });
    await fs.rmdir(root);
  });

  it("refuses a path row registered on another host, whoever asks", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    // The same path exists here, but the row describes another machine's disk.
    const local = path.join(root, "ws");
    await writeFile(path.join(local, "keep"), 1);
    const row = await store.register({
      kind: "workspace",
      locator: local,
      host: "worker-b",
      owner: JOB,
    });
    const result = await releaseResource(deps, row.id);
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.error : "", /another host/u);
    assert.equal(await exists(path.join(local, "keep")), true);
    assert.equal((await store.get(row.id))?.state, "releasing", "kept for its own host");
    await fs.rm(local, { recursive: true });
    await fs.rmdir(root);
  });
});

describe("per-job directories", () => {
  const temp = useTempRoot("jobdirs");

  it("points a child's home, temp and caches inside one tracked directory", async () => {
    const root = await temp.dir("root");
    const { store, deps } = setup(root);
    let jobRoot = "";
    await withJobDirs(deps, { root, host: HOST, owner: JOB }, async (dirs) => {
      jobRoot = dirs.root;
      assert.equal((await store.list())[0]?.kind, "job-home");
      for (const name of ["HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "XDG_CACHE_HOME"]) {
        const value = dirs.env[name] ?? "";
        assert.ok(
          value.startsWith(dirs.root + path.sep),
          `${name} must be inside the job directory`,
        );
      }
      for (const dir of [dirs.home, dirs.tmp, dirs.cache]) assert.equal(await exists(dir), true);
      await writeFile(path.join(dirs.home, ".cache", "tool", "blob"), 100);
    });
    assert.equal(await exists(jobRoot), false);
    await fs.rmdir(root);
  });

  it("can send chosen caches to a bounded shared store instead", () => {
    const shared = path.resolve("/srv/hail/deps/npm");
    const dirs = jobDirEnv(path.resolve("/srv/hail/work/job-1"), { npm_config_cache: shared });
    assert.equal(dirs.env["npm_config_cache"], shared);
    assert.equal(dirs.env["PIP_CACHE_DIR"], path.join(dirs.cache, "pip"));
  });
});

describe("CappedFile", () => {
  const temp = useTempRoot("capped");

  it("keeps the beginning, marks the cut once and drops the rest", async () => {
    const dir = await temp.dir("t");
    const target = path.join(dir, "run.jsonl");
    const file = await CappedFile.open(target, { maxBytes: 100 });
    await file.write("a".repeat(60));
    await file.write("b".repeat(60));
    await file.write("c".repeat(6000));
    await file.close();

    const text = await fs.readFile(target, "utf8");
    assert.ok(text.startsWith("a".repeat(60)));
    assert.equal(text.match(/output capped at 100 bytes/gu)?.length, 1);
    assert.ok(!text.includes("b") || text.indexOf("b") > 60);
    assert.ok(text.length < 200, "bounded: the cap plus one marker line");
    assert.equal(file.droppedBytes, 6060);
    await fs.rm(dir, { recursive: true });
  });

  it("rotates a log and never keeps more than the configured generations", async () => {
    const dir = await temp.dir("l");
    const target = path.join(dir, "hail.log");
    const file = await CappedFile.open(target, { maxBytes: 50, rotations: 2 });
    for (let line = 0; line < 20; line += 1)
      await file.write(`line ${String(line).padStart(2, "0")}\n`.padEnd(20, "."));
    await file.close();

    const names = (await fs.readdir(dir)).sort();
    assert.deepEqual(names, ["hail.log", "hail.log.1", "hail.log.2"]);
    let total = 0;
    for (const name of names) total += (await fs.stat(path.join(dir, name))).size;
    assert.ok(total <= 150, `at most three generations of 50 bytes, found ${String(total)}`);
    assert.match(
      await fs.readFile(target, "utf8"),
      /line 19/u,
      "the newest lines are in the live file",
    );
    await fs.rm(dir, { recursive: true });
  });

  it("appends to an existing file and counts what is already there", async () => {
    const dir = await temp.dir("a");
    const target = path.join(dir, "run.log");
    await fs.writeFile(target, "x".repeat(90));
    const file = await CappedFile.open(target, { maxBytes: 100 });
    await file.write("7".repeat(50));
    await file.close();
    assert.ok(!(await fs.readFile(target, "utf8")).includes("77"));
    await assert.rejects(CappedFile.open(target, { maxBytes: 0 }), TypeError);
    await fs.rm(dir, { recursive: true });
  });
});
