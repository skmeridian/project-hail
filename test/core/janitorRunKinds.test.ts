import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { formatJanitorReport } from "../../src/core/janitorReport.js";
import { checkDiskForAgentJobs, runJanitor } from "../../src/core/janitorRun.js";
import type { ResourceRemover } from "../../src/core/resourceTracking.js";
import type { OwnerRef } from "../../src/core/resources.js";
import { age, exists, useTempRoot, writeFile } from "../util/fsRemove.support.js";
import { DAY, HOST, HOUR, MINUTE, makeWorld, outcome } from "./janitorRun.support.js";

const job = (id: string): OwnerRef => ({ kind: "job", id, lease: "1" });
const THREAD: OwnerRef = { kind: "thread", id: "octo-org/widgets#7" };
const MB = 1024 * 1024;

describe("runJanitor: processes, branches and other non-path kinds", () => {
  const temp = useTempRoot("gc-kinds");

  it("stops an orphaned process before deleting the workspace it runs in", async () => {
    const world = await makeWorld(temp);
    const order: string[] = [];
    const ws = await world.workspace("ws", job("41"));
    await world.store.register({
      kind: "process",
      locator: "4242",
      host: HOST,
      owner: job("41"),
      meta: { startedAtMs: 1 },
    });
    world.advance(HOUR);
    const killer: ResourceRemover = async (resource) => {
      order.push(
        `kill ${resource.locator} (workspace present: ${String(await exists(ws.locator))})`,
      );
      return { removed: true, note: "killed" };
    };

    const report = await runJanitor(world.deps({ removers: { process: killer } }));

    assert.deepEqual(order, ["kill 4242 (workspace present: true)"]);
    assert.deepEqual(outcome(report), ["done owner-gone 4242", "done owner-gone ws"]);
    assert.equal(world.store.all().find((row) => row.kind === "process")?.error, "killed");
    await world.destroy();
  });

  it("reports a kind it has no remover for instead of pretending", async () => {
    const world = await makeWorld(temp);
    const row = await world.store.register({
      kind: "container",
      locator: "c0ffee",
      host: HOST,
      owner: job("41"),
    });
    world.advance(HOUR);
    const report = await runJanitor(world.deps());
    assert.deepEqual(outcome(report), ["failed owner-gone c0ffee"]);
    assert.match(report.items[0]?.detail ?? "", /no remover is configured for kind container/u);
    assert.equal((await world.store.get(row.id))?.state, "releasing");
    await world.destroy();
  });

  it("keeps a row whose remover declines, and retries it later with backoff", async () => {
    const world = await makeWorld(temp);
    let attempts = 0;
    const branch = await world.store.register({
      kind: "branch",
      locator: "octo-org/widgets:hail/fix-7",
      host: "worker-b",
      owner: THREAD,
    });
    const remover: ResourceRemover = () => {
      attempts += 1;
      return Promise.resolve(
        attempts < 2
          ? { removed: false, error: "an open pull request targets this branch" }
          : { removed: true },
      );
    };
    const deps = () => world.deps({ removers: { branch: remover } });
    world.advance(31 * DAY);

    assert.deepEqual(outcome(await runJanitor(deps())), ["failed expired fix-7"]);
    assert.deepEqual((await runJanitor(deps())).items, [], "inside the retry delay");
    world.advance(11 * MINUTE);
    assert.deepEqual(outcome(await runJanitor(deps())), ["done retry-release fix-7"]);
    assert.equal((await world.store.get(branch.id))?.state, "released");
    await world.destroy();
  });

  it("survives a remover that throws", async () => {
    const world = await makeWorld(temp);
    await world.store.register({ kind: "process", locator: "1", host: HOST, owner: job("41") });
    await world.workspace("ws", job("41"));
    world.advance(HOUR);
    const report = await runJanitor(
      world.deps({ removers: { process: () => Promise.reject(new Error("no such tool")) } }),
    );
    // The process may still be writing: its workspace is not deleted under it.
    assert.deepEqual(outcome(report), ["failed owner-gone 1", "skipped owner-gone ws"]);
    await world.destroy();
  });

  it("leaves a process whose worker still runs, and the files of ended jobs with it", async () => {
    const world = await makeWorld(temp);
    const ws = await world.workspace("ws", job("41"));
    const owner: OwnerRef = { kind: "run", id: "run-1" };
    await world.store.register({ kind: "process", locator: "4242", host: HOST, owner });
    world.advance(HOUR);
    const killed: string[] = [];
    const pass = (starterLives: () => Promise<boolean>) =>
      runJanitor(
        world.deps({
          starterLives,
          removers: {
            process: ({ locator }) => {
              killed.push(locator);
              return Promise.resolve({ removed: true });
            },
          },
        }),
      );

    for (const lives of [() => Promise.resolve(true), () => Promise.reject(new Error("no list"))]) {
      assert.deepEqual(outcome(await pass(lives)), [
        "skipped owner-gone 4242",
        "skipped owner-gone ws",
      ]);
    }
    assert.deepEqual([killed, await exists(ws.locator)], [[], true]);

    const last = await pass(() => Promise.resolve(false));
    assert.deepEqual(outcome(last), ["done owner-gone 4242", "done owner-gone ws"]);
    assert.deepEqual([killed, await exists(ws.locator)], [["4242"], false]);
    await world.destroy();
  });

  it("does not delete a path whose process could not be stopped, and does the rest", async () => {
    const world = await makeWorld(temp);
    const ws = await world.workspace("ws", job("41"));
    const other = await world.workspace("other", job("77"));
    await world.store.register({ kind: "process", locator: "4242", host: HOST, owner: job("41") });
    world.advance(HOUR);
    let alive = true;
    const killer: ResourceRemover = () =>
      Promise.resolve(alive ? { removed: false, error: "still running" } : { removed: true });

    const first = await runJanitor(world.deps({ removers: { process: killer } }));

    assert.deepEqual(outcome(first), [
      "done owner-gone other",
      "failed owner-gone 4242",
      "skipped owner-gone ws",
    ]);
    assert.equal(
      first.items.find((item) => item.status === "skipped")?.detail,
      "its process could not be stopped",
    );
    assert.equal(await exists(ws.locator), true);
    assert.equal(await exists(other.locator), false);
    assert.equal((await world.store.get(ws.id))?.state, "active");

    // While the kill is backing off the workspace still waits; once the
    // process is confirmed gone, the workspace follows.
    const waiting = await runJanitor(world.deps({ removers: { process: killer } }));
    assert.deepEqual(outcome(waiting), []);
    assert.equal(await exists(ws.locator), true);
    alive = false;
    world.advance(DAY);
    const last = await runJanitor(world.deps({ removers: { process: killer } }));
    assert.deepEqual(outcome(last), ["done expired ws", "done retry-release 4242"]);
    assert.equal(await exists(ws.locator), false);
    await world.destroy();
  });

  it("removes per-job homes, lock files and credential files of a dead job", async () => {
    const world = await makeWorld(temp);
    const make = async (kind: "job-home" | "git-lock" | "credential-file", name: string) => {
      const locator = path.join(world.work, name);
      await world.store.register({ kind, locator, host: HOST, owner: job("41") });
      await writeFile(
        kind === "job-home" ? path.join(locator, "home", ".cache", "blob") : locator,
        20,
      );
      return locator;
    };
    const paths = [
      await make("job-home", "job-home"),
      await make("git-lock", "index.lock"),
      await make("credential-file", "askpass-helper"),
    ];
    world.advance(HOUR);

    const report = await runJanitor(world.deps());

    assert.equal(report.counts["done"], 3);
    assert.equal(
      report.items[0]?.action.type === "release" && report.items[0].action.kind,
      "credential-file",
    );
    for (const target of paths) assert.equal(await exists(target), false, target);
    await world.destroy();
  });

  it("forgets the rows of a host that is gone for good", async () => {
    const world = await makeWorld(temp);
    const theirs = await world.store.register({
      kind: "workspace",
      locator: path.join(world.work, "on-another-machine"),
      host: "worker-gone",
      owner: THREAD,
    });
    world.advance(8 * DAY);
    const report = await runJanitor(world.deps());
    assert.deepEqual(outcome(report), ["done host-gone on-another-machine"]);
    assert.equal((await world.store.get(theirs.id))?.error, "host-gone");
    assert.match(formatJanitorReport(report), /forgot: workspace/u);
    await world.destroy();
  });
});

describe("runJanitor: pruning, stores and the disk budget", () => {
  const temp = useTempRoot("gc-prune");

  it("prunes old transcripts and the empty directories they leave", async () => {
    const world = await makeWorld(temp);
    const old = path.join(world.transcripts, "octo-org", "old.jsonl");
    const recent = path.join(world.transcripts, "recent.jsonl");
    const emptyDir = path.join(world.transcripts, "emptied");
    await writeFile(old, 300);
    await writeFile(recent, 200);
    await fs.mkdir(emptyDir);
    await age(old, 20 * DAY);
    await age(emptyDir, 20 * DAY);

    const report = await runJanitor(world.deps());

    assert.deepEqual(outcome(report), ["done prune-age emptied", "done prune-age old.jsonl"]);
    assert.equal(report.bytes, 300);
    assert.equal(await exists(recent), true);
    await world.destroy();
  });

  it("removes the directory of a pull request some time after its last log", async () => {
    const world = await makeWorld(temp);
    const dir = path.join(world.transcripts, "pr-7");
    await writeFile(path.join(dir, "run.log"), 300);
    await age(path.join(dir, "run.log"), 20 * DAY);
    assert.deepEqual(outcome(await runJanitor(world.deps())), ["done prune-age run.log"]);
    world.advance(4 * DAY);
    assert.deepEqual(outcome(await runJanitor(world.deps())), ["done prune-age pr-7"]);
    assert.equal(await exists(dir), false);
    await world.destroy();
  });

  it("removes a finished transcript that escaped its size cap", async () => {
    const world = await makeWorld(temp);
    await writeFile(path.join(world.transcripts, "runaway.jsonl"), 5000);
    await writeFile(path.join(world.transcripts, "normal.jsonl"), 100);
    const report = await runJanitor(
      world.deps({
        policy: { transcripts: { maxAgeMs: null, maxTotalBytes: null, maxFileBytes: 1000 } },
      }),
    );
    assert.deepEqual(outcome(report), ["done prune-oversize runaway.jsonl"]);
    await world.destroy();
  });

  it("keeps a shared store that a live workspace borrows from, then evicts it when idle", async () => {
    const world = await makeWorld(temp);
    const mirror = path.join(world.cache, "widgets.git");
    const cache = await world.store.register({
      kind: "cache",
      locator: mirror,
      host: HOST,
      owner: { kind: "host", id: HOST },
    });
    await writeFile(path.join(mirror, "objects", "pack"), 4000);
    const borrower = await world.store.register({
      kind: "workspace",
      locator: path.join(world.work, "ws"),
      host: HOST,
      owner: job("42"),
      dependsOn: cache.id,
    });
    world.leases.set(job("42"));
    world.advance(40 * DAY);

    const during = await runJanitor(world.deps());
    assert.deepEqual(during.items, []);
    assert.ok(during.warnings.some((warning) => warning.code === "expired-in-use"));
    assert.equal(await exists(mirror), true);

    await world.store.release(borrower.id);
    const afterwards = await runJanitor(world.deps());
    assert.deepEqual(outcome(afterwards), ["done store-idle widgets.git"]);
    assert.equal(await exists(mirror), false);
    await world.destroy();
  });

  it("removes a shared store only under its lock, and keeps one that is in use", async () => {
    const world = await makeWorld(temp);
    const locator = path.join(world.cache, "m-widgets.git");
    const row = await world.store.register({
      kind: "cache",
      locator,
      host: HOST,
      owner: { kind: "host", id: HOST },
      expiresAt: new Date(Date.now() + MINUTE),
    });
    await writeFile(path.join(locator, "pack"), 100);
    world.advance(HOUR);

    const busy = await runJanitor(world.deps({ lockStore: () => Promise.resolve(null) }));
    assert.deepEqual(outcome(busy), ["skipped expired m-widgets.git"]);
    assert.equal(busy.items[0]?.detail, "in use");
    assert.equal((await world.store.get(row.id))?.state, "active");

    const order: string[] = [];
    const lockStore = async (target: string) => {
      order.push(`lock ${path.basename(target)} ${String(await exists(target))}`);
      return async () => {
        order.push(`unlock ${String(await exists(target))}`);
      };
    };
    assert.deepEqual(outcome(await runJanitor(world.deps({ lockStore }))), [
      "done expired m-widgets.git",
    ]);
    assert.deepEqual(order, ["lock m-widgets.git true", "unlock false"]);
    await world.destroy();
  });

  it("evicts idle kept workspaces under disk pressure and reports the verdict once", async () => {
    const world = await makeWorld(temp);
    const idle = await world.workspace("ws-idle", THREAD, 3 * MB);
    world.advance(HOUR);
    const busy = await world.workspace("ws-busy", THREAD, 3 * MB);
    await world.store.hold(busy.id, job("42"));
    world.leases.set(job("42"));
    const policy = { disk: { maxBytes: 4 * MB, minFreeBytes: null } };

    const first = await runJanitor(world.deps({ policy }));
    assert.deepEqual(outcome(first), ["done disk-pressure ws-idle"]);
    assert.equal(await exists(idle.locator), false);
    assert.equal(first.diskBefore.reason, "max-disk");
    assert.equal(first.diskAfter?.acceptAgentJobs, true);
    assert.equal(world.events.filter((event) => event.name === "disk.blocked").length, 0);

    const tight = { disk: { maxBytes: MB, minFreeBytes: null } };
    await runJanitor(world.deps({ policy: tight }));
    await runJanitor(world.deps({ policy: tight }));
    assert.equal(world.events.filter((event) => event.name === "disk.blocked").length, 1);
    assert.equal(await exists(busy.locator), true, "a held workspace is never evicted");

    await runJanitor(world.deps({ policy }));
    assert.equal(world.events.filter((event) => event.name === "disk.recovered").length, 1);
    await world.destroy();
  });

  it("runs contributed maintenance after a real run only, and survives its failure", async () => {
    const world = await makeWorld(temp);
    const ran: string[] = [];
    const maintenance = [
      { id: "git.worktree-prune", run: () => Promise.reject(new Error("git missing")) },
      { id: "second", run: () => Promise.resolve(void ran.push("second")) },
    ];
    await runJanitor(world.deps({ maintenance }), { dryRun: true });
    assert.deepEqual(ran, []);
    await runJanitor(world.deps({ maintenance }));
    assert.deepEqual(ran, ["second"]);
    const failure = world.events.find((event) => event.name === "gc.maintenance.failed");
    assert.equal(failure?.fields["task"], "git.worktree-prune");
    await world.destroy();
  });
});

describe("checkDiskForAgentJobs", () => {
  const temp = useTempRoot("gc-disk");
  const GB = 1024 ** 3;

  it("refuses agent jobs under the free-space floor and says so once", async () => {
    const world = await makeWorld(temp);
    let freeBytes = GB;
    const deps = {
      ...world.deps({ readDisk: () => Promise.resolve({ totalBytes: 100 * GB, freeBytes }) }),
      diskPath: world.work,
    };
    const answers = await Promise.all(Array.from({ length: 6 }, () => checkDiskForAgentJobs(deps)));
    assert.ok(answers.every((answer) => !answer.accept && answer.reason === "min-free-disk"));
    assert.equal(answers.filter((answer) => answer.announce).length, 1);
    assert.equal(world.events.filter((event) => event.name === "disk.blocked").length, 1);

    freeBytes = 50 * GB;
    const recovered = await checkDiskForAgentJobs(deps);
    assert.deepEqual(recovered, { accept: true, reason: null, announce: true });
    assert.equal((await checkDiskForAgentJobs(deps)).announce, false);
    await world.destroy();
  });

  it("keeps refusing while the janitor's over-budget verdict stands", async () => {
    const world = await makeWorld(temp);
    await world.store.setDiskBlocked(HOST, "max-disk");
    const deps = { ...world.deps(), diskPath: world.work };
    const answer = await checkDiskForAgentJobs(deps);
    assert.deepEqual(answer, { accept: false, reason: "max-disk", announce: false });
    await world.destroy();
  });

  it("keeps the over-budget verdict when the disk is also short of space or unreadable", async () => {
    const world = await makeWorld(temp);
    await world.store.setDiskBlocked(HOST, "max-disk");
    for (const disk of [null, { totalBytes: 100 * GB, freeBytes: 1 }]) {
      const deps = {
        ...world.deps({ readDisk: () => Promise.resolve(disk) }),
        diskPath: world.work,
      };
      await checkDiskForAgentJobs(deps);
    }
    const [host] = await world.store.listHosts();
    assert.equal(host?.diskBlocked, "max-disk");
    await world.destroy();
  });

  it("refuses while the disk cannot be read, says so once, and does not flap with the janitor", async () => {
    const world = await makeWorld(temp);
    let disk: { totalBytes: number; freeBytes: number } | null = null;
    const readHostDisk = () => Promise.resolve(disk);
    const deps = { ...world.deps({ readHostDisk, readDisk: readHostDisk }), diskPath: world.work };
    for (let n = 0; n < 3; n += 1) {
      const { accept, reason } = await checkDiskForAgentJobs(deps);
      assert.deepEqual([accept, reason], [false, "disk-unreadable"]);
      // The janitor can read the disk it cleans; the host's verdict is still about both.
      const readDisk = () => Promise.resolve({ totalBytes: 100 * GB, freeBytes: 50 * GB });
      await runJanitor(world.deps({ readHostDisk, readDisk }));
    }
    const said = () => world.events.filter(({ name }) => name.startsWith("disk."));
    assert.deepEqual(
      said().map(({ name, fields }) => [name, fields["reason"]]),
      [["disk.blocked", "disk-unreadable"]],
    );
    disk = { totalBytes: 100 * GB, freeBytes: 50 * GB };
    assert.equal((await checkDiskForAgentJobs(deps)).accept, true);
    assert.equal(said().at(-1)?.name, "disk.recovered");
    await world.destroy();
  });
});
