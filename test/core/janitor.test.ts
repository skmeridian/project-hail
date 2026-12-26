import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { evaluateDisk, planJanitor, releaseRetryDelayMs } from "../../src/core/janitor.js";
import { ROOT_MARKER } from "../../src/core/janitorTypes.js";
import {
  DAY,
  HOUR,
  MB,
  MINUTE,
  WORK,
  ago,
  ahead,
  entry,
  input,
  job,
  listing,
  policy,
  releases,
  removals,
  row,
  thread,
  warningCodes,
} from "./janitor.support.js";

describe("planJanitor: leases and expiry", () => {
  it("does nothing when there is nothing to do", () => {
    const plan = planJanitor(input());
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(plan.warnings, []);
    assert.equal(plan.expectedFreedBytes, 0);
  });

  it("releases a resource whose owning job no longer holds a lease", () => {
    const crashed = row({ id: "10", owner: job("41") });
    const running = row({ id: "11", owner: job("42") });
    const plan = planJanitor(input({ resources: [crashed, running], live: [job("42")] }));
    assert.deepEqual(releases(plan), ["10:owner-gone"]);
  });

  it("gives a just-registered resource a grace period before its owner is doubted", () => {
    const fresh = row({ id: "10", owner: job("41"), createdAt: ago(30_000) });
    assert.deepEqual(releases(planJanitor(input({ resources: [fresh] }))), []);
    const older = row({ id: "10", owner: job("41"), createdAt: ago(2 * MINUTE) });
    assert.deepEqual(releases(planJanitor(input({ resources: [older] }))), ["10:owner-gone"]);
  });

  it("treats a retry of the same job as a different owner", () => {
    const fromAttempt1 = row({ id: "10", owner: job("41", "1") });
    const fromAttempt2 = row({ id: "11", owner: job("41", "2") });
    const plan = planJanitor(
      input({ resources: [fromAttempt1, fromAttempt2], live: [job("41", "2")] }),
    );
    assert.deepEqual(releases(plan), ["10:owner-gone"]);
  });

  it("releases an expired resource that holds no lease", () => {
    const kept = row({ id: "10", owner: thread(), expiresAt: ago(1) });
    const current = row({ id: "11", owner: thread(), expiresAt: ahead(HOUR) });
    assert.deepEqual(releases(planJanitor(input({ resources: [kept, current] }))), ["10:expired"]);
  });

  it("never removes a resource under a live lease, even past its expiry", () => {
    const overdue = row({ id: "10", owner: job("42"), expiresAt: ago(HOUR) });
    const plan = planJanitor(input({ resources: [overdue], live: [job("42")] }));
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["expired-in-use"]);
    assert.equal(plan.warnings[0]?.resourceId, "10");
  });

  it("protects a kept workspace while a live job holds it, and stops when the holder dies", () => {
    const held = row({ id: "10", owner: thread(), holder: job("42"), expiresAt: ago(1) });
    assert.deepEqual(releases(planJanitor(input({ resources: [held], live: [job("42")] }))), []);
    assert.deepEqual(releases(planJanitor(input({ resources: [held] }))), ["10:expired"]);
  });

  it("does not release a kept workspace merely because its last holder died", () => {
    const kept = row({ id: "10", owner: thread(), holder: job("42") });
    assert.deepEqual(planJanitor(input({ resources: [kept] })).actions, []);
  });

  it("fails safe when leases cannot be read: leased owners count as alive", () => {
    const jobOwned = row({ id: "10", owner: job("41"), expiresAt: ago(HOUR) });
    const threadOwned = row({ id: "11", owner: thread(), expiresAt: ago(HOUR) });
    const plan = planJanitor({
      ...input({ resources: [jobOwned, threadOwned] }),
      owners: { readable: false, live: new Set() },
    });
    assert.deepEqual(releases(plan), ["11:expired"], "expiry without a lease still applies");
    assert.ok(warningCodes(plan).includes("owners-unreadable"));
  });

  it("kills orphaned tracked processes like any other ownerless resource", () => {
    const orphan = row({
      id: "10",
      kind: "process",
      locator: "4242",
      owner: { kind: "run", id: "r1" },
    });
    const plan = planJanitor(input({ resources: [orphan] }));
    assert.deepEqual(plan.actions, [
      {
        type: "release",
        resourceId: "10",
        kind: "process",
        locator: "4242",
        reason: "owner-gone",
        version: 1,
        bytes: null,
      },
    ]);
  });

  it("ignores released rows", () => {
    const done = row({ id: "10", state: "released", expiresAt: ago(DAY), releasedAt: ago(HOUR) });
    assert.deepEqual(planJanitor(input({ resources: [done] })).actions, []);
  });
});

describe("planJanitor: interrupted and failed removals", () => {
  it("leaves a removal in progress alone, then takes it over", () => {
    const inProgress = row({ id: "10", state: "releasing", updatedAt: ago(MINUTE) });
    assert.deepEqual(planJanitor(input({ resources: [inProgress], live: [job("1")] })).actions, []);
    const abandoned = row({ id: "10", state: "releasing", updatedAt: ago(5 * MINUTE) });
    assert.deepEqual(releases(planJanitor(input({ resources: [abandoned] }))), [
      "10:retry-release",
    ]);
  });

  it("backs off between failed removal attempts", () => {
    const failedTwice = (updatedAgo: number) =>
      row({
        id: "10",
        state: "releasing",
        attempts: 2,
        updatedAt: ago(updatedAgo),
        error: "EBUSY",
      });
    assert.deepEqual(planJanitor(input({ resources: [failedTwice(19 * MINUTE)] })).actions, []);
    assert.deepEqual(releases(planJanitor(input({ resources: [failedTwice(20 * MINUTE)] }))), [
      "10:retry-release",
    ]);
  });

  it("doubles the retry delay per attempt up to a day", () => {
    assert.equal(releaseRetryDelayMs(0, 1000), 1000);
    assert.equal(releaseRetryDelayMs(3, 1000), 8000);
    assert.equal(releaseRetryDelayMs(8, 1000), 256_000);
    assert.equal(releaseRetryDelayMs(500, 1000), 256_000);
    assert.equal(releaseRetryDelayMs(8, HOUR), DAY);
    assert.equal(releaseRetryDelayMs(-1, 1000), 1000);
  });
});

describe("planJanitor: hosts", () => {
  it("leaves another host's resources to that host's janitor", () => {
    const theirs = row({ id: "10", host: "worker-b", owner: job("41"), expiresAt: ago(DAY) });
    const plan = planJanitor(
      input({
        resources: [theirs],
        hosts: [{ host: "worker-b", lastSeenAt: ago(HOUR), diskBlocked: null }],
      }),
    );
    assert.deepEqual(plan.actions, []);
  });

  it("forgets the rows of a host that has been silent too long", () => {
    const theirs = row({ id: "10", host: "worker-b", owner: job("41") });
    const plan = planJanitor(
      input({
        resources: [theirs],
        hosts: [{ host: "worker-b", lastSeenAt: ago(8 * DAY), diskBlocked: null }],
      }),
    );
    assert.deepEqual(plan.actions, [
      {
        type: "forget",
        resourceId: "10",
        kind: "workspace",
        locator: theirs.locator,
        host: "worker-b",
        reason: "host-gone",
      },
    ]);
  });

  it("measures the silence of a host on the database's clock, whatever this host's own says", () => {
    const theirs = row({ id: "10", host: "worker-b", owner: job("41") });
    const seenThenPlanned = (lastSeenAt: Date, now: Date): unknown[] => [
      ...planJanitor({
        ...input({
          resources: [theirs],
          hosts: [{ host: "worker-b", lastSeenAt, diskBlocked: null }],
        }),
        now,
      }).actions,
    ];
    assert.deepEqual(seenThenPlanned(ago(HOUR), ahead(30 * DAY)), [], "this clock is ahead");
    assert.equal(seenThenPlanned(ago(8 * DAY), ago(30 * DAY)).length, 1, "this clock is behind");
  });

  it("judges a host that never reported by its rows' last sign of life", () => {
    const stale = row({
      id: "10",
      host: "lambda-1",
      updatedAt: ago(8 * DAY),
      lastUsedAt: ago(9 * DAY),
    });
    const recent = row({
      id: "11",
      host: "lambda-2",
      updatedAt: ago(8 * DAY),
      lastUsedAt: ago(DAY),
    });
    const plan = planJanitor(input({ resources: [stale, recent] }));
    assert.deepEqual(
      plan.actions.map((action) => (action.type === "forget" ? action.resourceId : action.type)),
      ["10"],
    );
  });

  it("does not forget a remote row whose owner still holds a lease", () => {
    const theirs = row({
      id: "10",
      host: "worker-b",
      owner: job("42"),
      updatedAt: ago(30 * DAY),
      lastUsedAt: ago(30 * DAY),
    });
    assert.deepEqual(planJanitor(input({ resources: [theirs], live: [job("42")] })).actions, []);
  });

  it("releases a branch from any host, because a branch lives on the code host", () => {
    const branch = row({
      id: "10",
      kind: "branch",
      locator: "octo-org/widgets:hail/fix-7",
      host: "worker-b",
      owner: thread(),
      expiresAt: ago(1),
    });
    assert.deepEqual(releases(planJanitor(input({ resources: [branch] }))), ["10:expired"]);
  });
});

describe("planJanitor: dependencies", () => {
  it("keeps a cache that a staying workspace borrows from", () => {
    const cache = row({ id: "1", kind: "cache", owner: thread(), expiresAt: ago(1) });
    const workspace = row({ id: "2", owner: job("42"), dependsOn: "1" });
    const plan = planJanitor(input({ resources: [cache, workspace], live: [job("42")] }));
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["needed-by-live"]);
  });

  it("removes dependents before what they depend on", () => {
    const repo = row({ id: "1", owner: thread(), expiresAt: ago(1), createdAt: ago(3 * HOUR) });
    const worktree = row({ id: "2", kind: "worktree", owner: job("41"), dependsOn: "1" });
    const nested = row({ id: "3", kind: "tempdir", owner: job("41"), dependsOn: "2" });
    const plan = planJanitor(input({ resources: [repo, worktree, nested] }));
    assert.deepEqual(releases(plan), ["3:owner-gone", "2:owner-gone", "1:expired"]);
  });

  it("keeps the whole chain when the leaf is in use", () => {
    const repo = row({ id: "1", owner: thread(), expiresAt: ago(1) });
    const worktree = row({
      id: "2",
      kind: "worktree",
      owner: thread(),
      expiresAt: ago(1),
      dependsOn: "1",
    });
    const leaf = row({ id: "3", kind: "tempdir", owner: job("42"), dependsOn: "2" });
    const plan = planJanitor(input({ resources: [repo, worktree, leaf], live: [job("42")] }));
    assert.deepEqual(plan.actions, []);
  });

  it("stops every process before any path, whatever the dependency depths", () => {
    const cache = row({ id: "1", kind: "cache", owner: thread(), expiresAt: ago(1) });
    // Depth 1: by depth alone this workspace would be removed first.
    const workspace = row({ id: "2", owner: job("41"), dependsOn: "1" });
    const agent = row({ id: "3", kind: "process", locator: "4242", owner: job("41") });
    const sidecar = row({ id: "4", kind: "container", locator: "c1", owner: job("41") });
    const plan = planJanitor(input({ resources: [cache, workspace, agent, sidecar] }));
    assert.deepEqual(releases(plan), ["3:owner-gone", "4:owner-gone", "2:owner-gone", "1:expired"]);
  });

  it("stops a process first even when a path claims to depend on it", () => {
    const agent = row({ id: "1", kind: "process", locator: "4242", owner: job("41") });
    const scratch = row({ id: "2", kind: "tempdir", owner: job("41"), dependsOn: "1" });
    const plan = planJanitor(input({ resources: [agent, scratch] }));
    assert.deepEqual(releases(plan), ["1:owner-gone", "2:owner-gone"]);
  });

  it("survives a dependency cycle in bad data", () => {
    const a = row({ id: "1", owner: thread(), expiresAt: ago(1), dependsOn: "2" });
    const b = row({ id: "2", owner: thread(), expiresAt: ago(1), dependsOn: "1" });
    assert.equal(releases(planJanitor(input({ resources: [a, b] }))).length, 2);
  });
});

describe("planJanitor: a path and the process that may be writing to it", () => {
  it("keeps an expired path while a process of the same owner is not being stopped", () => {
    const workspace = row({ id: "1", owner: thread(), expiresAt: ago(1) });
    const agent = row({ id: "2", kind: "process", locator: "4242", owner: thread() });
    const plan = planJanitor(input({ resources: [workspace, agent] }));
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["writer-alive"]);
  });

  it("keeps the path while the removal of its process is still backing off", () => {
    const workspace = row({ id: "1", owner: job("41") });
    const stuck = row({
      id: "2",
      kind: "process",
      locator: "4242",
      owner: job("41"),
      state: "releasing",
      attempts: 3,
      updatedAt: ago(MINUTE),
    });
    const plan = planJanitor(input({ resources: [workspace, stuck] }));
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["writer-alive"]);
  });

  it("keeps a path its holder's process could write to, and one a process depends on", () => {
    const kept = row({ id: "1", owner: thread(), holder: job("42"), expiresAt: ago(1) });
    const holderProcess = row({ id: "2", kind: "process", locator: "1", owner: job("42") });
    const scratch = row({ id: "3", kind: "tempdir", owner: thread("octo-org/widgets#8") });
    const user = row({
      id: "4",
      kind: "process",
      locator: "2",
      owner: { kind: "host", id: "worker-a" },
      dependsOn: "3",
    });
    const resources = [kept, holderProcess, { ...scratch, expiresAt: ago(1) }, user];
    // The holder's lease has ended and its process row is young: not selected yet.
    const young = resources.map((r) => (r.id === "2" ? { ...r, createdAt: ago(MINUTE) } : r));
    const plan = planJanitor(input({ resources: young }));
    assert.deepEqual(plan.actions, []);
  });

  it("does not hold a path back for a process of another owner or another host", () => {
    const workspace = row({ id: "1", owner: thread(), expiresAt: ago(1) });
    const stranger = row({
      id: "2",
      kind: "process",
      locator: "1",
      owner: thread("octo-org/widgets#8"),
    });
    const elsewhere = row({
      id: "3",
      kind: "process",
      locator: "2",
      owner: thread(),
      host: "worker-b",
    });
    const plan = planJanitor(
      input({
        resources: [workspace, stranger, elsewhere],
        hosts: [{ host: "worker-b", lastSeenAt: ago(MINUTE), diskBlocked: null }],
      }),
    );
    assert.deepEqual(releases(plan), ["1:expired"]);
  });

  it("does not evict under disk pressure a path whose process stays", () => {
    const busy = row({ id: "1", kind: "cache", owner: thread(), lastUsedAt: ago(DAY) });
    const writer = row({ id: "2", kind: "process", locator: "1", owner: thread() });
    const idle = row({
      id: "3",
      kind: "cache",
      owner: thread("octo-org/widgets#8"),
      lastUsedAt: ago(HOUR),
    });
    const measured = new Map([
      ["1", { exists: true, bytes: 600 * MB, newestMtimeMs: 0, complete: true }],
      ["3", { exists: true, bytes: 600 * MB, newestMtimeMs: 0, complete: true }],
    ]);
    const plan = planJanitor(
      input({
        resources: [busy, writer, idle],
        measured,
        roots: [listing("work", [], { totalBytes: 1200 * MB })],
        policy: policy({ disk: { maxBytes: 1000 * MB, minFreeBytes: null } }),
      }),
    );
    assert.deepEqual(releases(plan), ["3:disk-pressure"]);
  });
});

describe("planJanitor: orphan sweep", () => {
  const tracked = row({
    id: "1",
    locator: path.join(WORK, "octo-org", "ws-live"),
    owner: job("42"),
  });

  it("removes an untracked directory a crashed job left behind", () => {
    const left = entry(path.join(WORK, "ws-crashed"), { bytes: 40 * MB });
    const plan = planJanitor(input({ roots: [listing("work", [left])] }));
    assert.deepEqual(plan.actions, [
      {
        type: "remove-path",
        path: left.path,
        root: WORK,
        role: "work",
        reason: "orphan",
        bytes: 40 * MB,
      },
    ]);
    assert.equal(plan.expectedFreedBytes, 40 * MB);
  });

  it("leaves a young untracked entry alone", () => {
    const young = entry(path.join(WORK, "just-made"), {
      newestMtimeMs: ago(59 * MINUTE).getTime(),
    });
    assert.deepEqual(planJanitor(input({ roots: [listing("work", [young])] })).actions, []);
  });

  it("never sweeps a tracked resource, what is inside it, or a directory that holds one", () => {
    const entries = [
      entry(tracked.locator),
      entry(path.join(tracked.locator, "node_modules")),
      entry(path.join(WORK, "octo-org")),
      entry(path.join(WORK, "octo-org", "ws-stale")),
    ];
    const plan = planJanitor(
      input({ resources: [tracked], live: [job("42")], roots: [listing("work", entries)] }),
    );
    assert.deepEqual(removals(plan), ["ws-stale:orphan"]);
  });

  it("still protects a path whose row is mid-removal", () => {
    const releasing = row({ id: "1", state: "releasing", updatedAt: ago(1000) });
    const plan = planJanitor(
      input({ resources: [releasing], roots: [listing("work", [entry(releasing.locator)])] }),
    );
    assert.deepEqual(plan.actions, []);
  });

  it("keeps a path another host registered, and says so: both may share the volume", () => {
    const theirs = row({ id: "1", host: "worker-b", locator: path.join(WORK, "ws-x") });
    const plan = planJanitor(
      input({
        resources: [theirs],
        live: [job("1")],
        roots: [listing("work", [entry(path.join(WORK, "ws-x"))])],
      }),
    );
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(
      plan.warnings.map((warning) => warning.code),
      ["tracked-by-other-host"],
    );
  });

  it("refuses to sweep a root without the marker file", () => {
    const stray = entry(path.join(WORK, "thesis-final"));
    const plan = planJanitor(input({ roots: [listing("work", [stray], { managed: false })] }));
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["root-unmanaged"]);
  });

  it("does not sweep a root it could not list", () => {
    const plan = planJanitor(
      input({ roots: [listing("work", [entry(path.join(WORK, "x"))], { readable: false })] }),
    );
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["root-unreadable"]);
  });

  it("never removes the marker, the root, or anything outside the root", () => {
    const entries = [
      entry(path.join(WORK, ROOT_MARKER), { type: "file" }),
      entry(WORK),
      entry(path.dirname(WORK)),
      entry(path.join(path.dirname(WORK), "elsewhere")),
    ];
    assert.deepEqual(planJanitor(input({ roots: [listing("work", entries)] })).actions, []);
  });

  it("does not sweep on age an entry it could not fully read", () => {
    const partial = entry(path.join(WORK, "unreadable"), { complete: false });
    assert.deepEqual(planJanitor(input({ roots: [listing("work", [partial])] })).actions, []);
  });

  it("sweeps untracked entries in the cache root too", () => {
    const stale = entry(path.join(path.dirname(WORK), "cache", "old-mirror.git"));
    assert.deepEqual(removals(planJanitor(input({ roots: [listing("cache", [stale])] }))), [
      "old-mirror.git:orphan",
    ]);
  });

  it("orders path removals deterministically", () => {
    const entries = ["c", "a", "b"].map((name) => entry(path.join(WORK, name)));
    assert.deepEqual(removals(planJanitor(input({ roots: [listing("work", entries)] }))), [
      "a:orphan",
      "b:orphan",
      "c:orphan",
    ]);
  });
});

describe("evaluateDisk", () => {
  const limits = { maxBytes: 100, minFreeBytes: 50 };
  const disk = (freeBytes: number) => ({ totalBytes: 1000, freeBytes });

  it("accepts when both limits hold, at the boundary too", () => {
    assert.deepEqual(evaluateDisk(disk(50), 100, limits), {
      acceptAgentJobs: true,
      reason: null,
      freeBytes: 50,
      usedBytes: 100,
    });
  });

  it("refuses under the free-space floor", () => {
    const verdict = evaluateDisk(disk(49), 10, limits);
    assert.deepEqual([verdict.acceptAgentJobs, verdict.reason], [false, "min-free-disk"]);
  });

  it("refuses over the usage budget", () => {
    const verdict = evaluateDisk(disk(500), 101, limits);
    assert.deepEqual([verdict.acceptAgentJobs, verdict.reason], [false, "max-disk"]);
  });

  it("blocks when free space is unknown, and says over budget first", () => {
    assert.equal(evaluateDisk(null, null, limits).reason, "disk-unreadable");
    assert.equal(evaluateDisk(null, 101, limits).reason, "max-disk");
    assert.equal(evaluateDisk(disk(0), 101, limits).reason, "max-disk");
  });

  it("does not block on a use it does not know, or a limit that is off", () => {
    assert.equal(evaluateDisk(disk(50), null, limits).acceptAgentJobs, true);
    const off = { maxBytes: null, minFreeBytes: null };
    assert.equal(evaluateDisk(null, null, off).acceptAgentJobs, true);
    assert.equal(
      evaluateDisk(disk(0), 10 ** 12, { maxBytes: null, minFreeBytes: null }).acceptAgentJobs,
      true,
    );
  });
});

describe("planJanitor: reporting", () => {
  it("is deterministic", () => {
    const build = () =>
      input({
        resources: [
          row({ id: "2", owner: job("41") }),
          row({ id: "1", owner: thread(), expiresAt: ago(1) }),
        ],
        roots: [listing("work", [entry(path.join(WORK, "zz")), entry(path.join(WORK, "aa"))])],
      });
    assert.deepEqual(planJanitor(build()), planJanitor(build()));
  });

  it("uses measured bytes, falling back to the recorded size", () => {
    const measured = row({ id: "1", owner: job("41"), sizeBytes: 5 });
    const recorded = row({ id: "2", owner: job("41"), sizeBytes: 7 });
    const plan = planJanitor(
      input({
        resources: [measured, recorded],
        measured: new Map([["1", { exists: true, bytes: 100, newestMtimeMs: 0, complete: true }]]),
      }),
    );
    assert.equal(plan.expectedFreedBytes, 107);
  });

  it("reports the disk verdict as it is before cleaning", () => {
    const plan = planJanitor(
      input({
        disk: { totalBytes: 1000 * MB, freeBytes: 10 * MB },
        policy: policy({ disk: { maxBytes: null, minFreeBytes: 100 * MB } }),
      }),
    );
    assert.equal(plan.disk.acceptAgentJobs, false);
    assert.equal(plan.disk.reason, "min-free-disk");
    assert.ok(warningCodes(plan).includes("over-budget"));
  });
});
