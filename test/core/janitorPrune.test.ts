import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { planJanitor } from "../../src/core/janitor.js";
import type { JanitorInput, JanitorPolicy } from "../../src/core/janitorTypes.js";
import {
  CACHE,
  DAY,
  DEPS,
  HOUR,
  LOGS,
  MB,
  THIS_HOST,
  TRANSCRIPTS,
  WORK,
  ago,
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

const file = (root: string, name: string, bytes: number, ageMs: number) =>
  entry(path.join(root, name), { type: "file", bytes, newestMtimeMs: ago(ageMs).getTime() });
const facts = (bytes: number, ageMs = HOUR) => ({
  exists: true,
  bytes,
  newestMtimeMs: ago(ageMs).getTime(),
  complete: true,
});

describe("planJanitor: transcripts", () => {
  const limits = policy({
    transcripts: { maxAgeMs: 14 * DAY, maxTotalBytes: 100 * MB, maxFileBytes: null },
  });

  it("prunes transcript files older than the age limit", () => {
    const files = [
      file(TRANSCRIPTS, "old.jsonl", MB, 15 * DAY),
      file(TRANSCRIPTS, "edge.jsonl", MB, 14 * DAY),
      file(TRANSCRIPTS, "new.jsonl", MB, DAY),
    ];
    const plan = planJanitor(input({ roots: [listing("transcripts", files)], policy: limits }));
    assert.deepEqual(removals(plan), ["edge.jsonl:prune-age", "old.jsonl:prune-age"]);
  });

  it("prunes oldest first until the total fits", () => {
    const files = [
      file(TRANSCRIPTS, "a.jsonl", 40 * MB, 4 * DAY),
      file(TRANSCRIPTS, "b.jsonl", 40 * MB, 3 * DAY),
      file(TRANSCRIPTS, "c.jsonl", 40 * MB, 2 * DAY),
      file(TRANSCRIPTS, "d.jsonl", 40 * MB, DAY),
    ];
    const plan = planJanitor(input({ roots: [listing("transcripts", files)], policy: limits }));
    assert.deepEqual(removals(plan), ["a.jsonl:prune-size", "b.jsonl:prune-size"]);
    assert.equal(plan.expectedFreedBytes, 80 * MB);
  });

  it("counts a transcript still being written toward the total but never prunes it", () => {
    const beingWritten = row({
      id: "1",
      kind: "transcript",
      locator: path.join(TRANSCRIPTS, "running.jsonl"),
      owner: { kind: "run", id: "r9" },
      createdAt: ago(30 * DAY),
    });
    const files = [
      file(TRANSCRIPTS, "running.jsonl", 90 * MB, 30 * DAY),
      file(TRANSCRIPTS, "x.jsonl", 20 * MB, 2 * DAY),
      file(TRANSCRIPTS, "y.jsonl", 20 * MB, DAY),
    ];
    const plan = planJanitor(
      input({
        resources: [beingWritten],
        live: [{ kind: "run", id: "r9" }],
        measured: new Map([["1", facts(90 * MB, 30 * DAY)]]),
        roots: [listing("transcripts", files)],
        policy: limits,
      }),
    );
    assert.deepEqual(releases(plan), []);
    assert.deepEqual(removals(plan), ["x.jsonl:prune-size", "y.jsonl:prune-size"]);
  });

  it("prunes a finished tracked transcript through its ledger row, once", () => {
    const kept = row({
      id: "1",
      kind: "transcript",
      locator: path.join(TRANSCRIPTS, "kept.jsonl"),
      owner: thread(),
    });
    const plan = planJanitor(
      input({
        resources: [kept],
        measured: new Map([["1", facts(MB, 20 * DAY)]]),
        roots: [listing("transcripts", [file(TRANSCRIPTS, "kept.jsonl", MB, 20 * DAY)])],
        policy: limits,
      }),
    );
    assert.deepEqual(releases(plan), ["1:prune-age"]);
    assert.deepEqual(removals(plan), []);
  });

  it("keeps the log of a run whose worker died until the age limit, not until the owner is gone", () => {
    const log = (id: string, ageMs: number) =>
      row({
        id,
        kind: "transcript",
        locator: path.join(TRANSCRIPTS, `${id}.log`),
        owner: { kind: "run", id: `run-${id}` },
        createdAt: ago(ageMs),
        expiresAt: ago(HOUR),
      });
    const plan = planJanitor(
      input({
        resources: [log("1", 2 * DAY), log("2", 15 * DAY)],
        measured: new Map([
          ["1", facts(MB, 2 * DAY)],
          ["2", facts(MB, 15 * DAY)],
        ]),
        roots: [listing("transcripts", [])],
        policy: limits,
      }),
    );
    assert.deepEqual(releases(plan), ["2:prune-age"]);
  });

  it("applies no limit that is switched off", () => {
    const files = [file(TRANSCRIPTS, "ancient.jsonl", 900 * MB, 900 * DAY)];
    const off = policy({
      transcripts: { maxAgeMs: null, maxTotalBytes: null, maxFileBytes: null },
    });
    assert.deepEqual(
      planJanitor(input({ roots: [listing("transcripts", files)], policy: off })).actions,
      [],
    );
  });

  it("keeps the newest log of each open pull request beyond its age, not beyond the total size", () => {
    const log = (id: string, days: number) =>
      row({
        ...{ id, kind: "transcript", locator: path.join(TRANSCRIPTS, `${id}.log`) },
        ...{ owner: { kind: "run", id: `run-${id}` }, createdAt: ago(days * DAY) },
        ...{ sizeBytes: 60 * MB },
      });
    const resources = [log("old", 40), log("newest", 30), log("closed", 20), log("other", 25)];
    const openRuns = new Map([
      ...(["run-old", "run-newest"] as const).map((id) => [id, "octo-org/widgets#7"] as const),
      ["run-other", "octo-org/widgets#8"],
    ]);
    const gone = (rules: JanitorPolicy, open: JanitorInput["openRuns"]): string[] =>
      releases(planJanitor(input({ resources, openRuns: open, policy: rules }))).sort();
    const byAge = policy({ transcripts: { ...limits.transcripts, maxTotalBytes: null } });
    assert.deepEqual(gone(byAge, openRuns), ["closed:prune-age", "old:prune-age"]);
    assert.deepEqual(gone(byAge, null), [], "nobody can tell which pull request is open");
    const both = ["closed:prune-age", "newest:prune-size", "old:prune-age"];
    assert.deepEqual(gone(limits, openRuns), both, "two of 60 MB are more than 100 MB");
  });

  it("prunes nothing from a transcripts root without the marker", () => {
    const files = [file(TRANSCRIPTS, "old.jsonl", MB, 99 * DAY)];
    const plan = planJanitor(
      input({ roots: [listing("transcripts", files, { managed: false })], policy: limits }),
    );
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["root-unmanaged"]);
  });
});

describe("planJanitor: logs", () => {
  const limits = policy({
    logs: { maxAgeMs: 7 * DAY, maxTotalBytes: 50 * MB, maxFileBytes: null, keepNewest: 1 },
  });

  it("prunes old logs but never the newest file, which may be open", () => {
    const files = [
      file(LOGS, "hail.3.log", MB, 30 * DAY),
      file(LOGS, "hail.2.log", MB, 20 * DAY),
      file(LOGS, "hail.log", MB, 10 * DAY),
    ];
    const plan = planJanitor(input({ roots: [listing("logs", files)], policy: limits }));
    assert.deepEqual(removals(plan), ["hail.2.log:prune-age", "hail.3.log:prune-age"]);
  });

  it("keeps the newest log even when it alone exceeds the size limit", () => {
    const files = [file(LOGS, "hail.log", 80 * MB, HOUR), file(LOGS, "hail.1.log", 10 * MB, DAY)];
    const plan = planJanitor(input({ roots: [listing("logs", files)], policy: limits }));
    assert.deepEqual(removals(plan), ["hail.1.log:prune-size"]);
  });
});

describe("planJanitor: git cache", () => {
  const cache = (id: string, usedAgo: number) =>
    row({
      id,
      kind: "cache",
      locator: path.join(CACHE, `mirror-${id}.git`),
      owner: THIS_HOST,
      lastUsedAt: ago(usedAgo),
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    });
  const sizes = (bytes: number, ids: string[]) => new Map(ids.map((id) => [id, facts(bytes)]));

  it("evicts mirrors nobody has used for the idle limit", () => {
    const plan = planJanitor(
      input({
        resources: [cache("1", 31 * DAY), cache("2", 29 * DAY)],
        policy: policy({ cache: { maxIdleMs: 30 * DAY, maxTotalBytes: null } }),
      }),
    );
    assert.deepEqual(releases(plan), ["1:store-idle"]);
  });

  it("evicts least recently used mirrors until the cache fits", () => {
    const plan = planJanitor(
      input({
        resources: [cache("1", 3 * DAY), cache("2", 5 * DAY), cache("3", DAY), cache("4", 4 * DAY)],
        measured: sizes(100 * MB, ["1", "2", "3", "4"]),
        policy: policy({ cache: { maxIdleMs: null, maxTotalBytes: 250 * MB } }),
      }),
    );
    assert.deepEqual(releases(plan).sort(), ["2:store-quota", "4:store-quota"]);
  });

  it("skips a mirror a workspace still borrows from and evicts the next one", () => {
    const borrower = row({ id: "9", owner: job("42"), dependsOn: "2" });
    const plan = planJanitor(
      input({
        resources: [cache("1", 3 * DAY), cache("2", 5 * DAY), cache("3", DAY), borrower],
        live: [job("42")],
        measured: sizes(100 * MB, ["1", "2", "3"]),
        policy: policy({ cache: { maxIdleMs: null, maxTotalBytes: 250 * MB } }),
      }),
    );
    assert.deepEqual(releases(plan), ["1:store-quota"]);
  });

  it("evicts a mirror together with a dead workspace that borrowed from it", () => {
    const deadBorrower = row({ id: "9", owner: job("41"), dependsOn: "1" });
    const plan = planJanitor(
      input({
        resources: [cache("1", 40 * DAY), deadBorrower],
        policy: policy({ cache: { maxIdleMs: 30 * DAY, maxTotalBytes: null } }),
      }),
    );
    assert.deepEqual(releases(plan), ["9:owner-gone", "1:store-idle"]);
  });
});

describe("planJanitor: disk pressure", () => {
  const kept = (id: string, usedAgo: number, extra = {}) =>
    row({ id, owner: thread(`octo-org/widgets#${id}`), lastUsedAt: ago(usedAgo), ...extra });
  const mirror = row({
    id: "50",
    kind: "cache",
    locator: path.join(CACHE, "widgets.git"),
    owner: THIS_HOST,
    lastUsedAt: ago(DAY),
  });
  const budget = (maxBytes: number | null, minFreeBytes: number | null = null) =>
    policy({ disk: { maxBytes, minFreeBytes }, cache: { maxIdleMs: null, maxTotalBytes: null } });
  const workRoot = (totalBytes: number) => listing("work", [], { totalBytes });

  it("evicts idle kept workspaces, least recently used first, until under budget", () => {
    const rows = [kept("1", 2 * DAY), kept("2", 5 * DAY), kept("3", DAY)];
    const plan = planJanitor(
      input({
        resources: rows,
        measured: new Map(rows.map((item) => [item.id, facts(100 * MB)])),
        roots: [workRoot(300 * MB)],
        policy: budget(150 * MB),
      }),
    );
    assert.deepEqual(releases(plan).sort(), ["1:disk-pressure", "2:disk-pressure"]);
    assert.equal(plan.disk.reason, "max-disk");
    assert.deepEqual(warningCodes(plan), []);
  });

  it("counts what is already being removed before evicting anything more", () => {
    const dead = row({ id: "1", owner: job("41") });
    const idle = kept("2", 5 * DAY);
    const plan = planJanitor(
      input({
        resources: [dead, idle],
        measured: new Map([
          ["1", facts(200 * MB)],
          ["2", facts(100 * MB)],
        ]),
        roots: [workRoot(300 * MB)],
        policy: budget(150 * MB),
      }),
    );
    assert.deepEqual(releases(plan), ["1:owner-gone"]);
  });

  it("evicts to regain free space, and takes the cache only after idle workspaces", () => {
    const idle = kept("1", 5 * DAY);
    const plan = planJanitor(
      input({
        resources: [idle, mirror],
        measured: new Map([
          ["1", facts(100 * MB)],
          ["50", facts(500 * MB)],
        ]),
        disk: { totalBytes: 10_000 * MB, freeBytes: 50 * MB },
        policy: budget(null, 200 * MB),
      }),
    );
    assert.deepEqual(releases(plan), ["1:disk-pressure", "50:disk-pressure"]);
    assert.equal(plan.disk.reason, "min-free-disk");
  });

  it("leaves the cache alone when idle workspaces are enough", () => {
    const idle = kept("1", 5 * DAY);
    const plan = planJanitor(
      input({
        resources: [idle, mirror],
        measured: new Map([
          ["1", facts(300 * MB)],
          ["50", facts(500 * MB)],
        ]),
        disk: { totalBytes: 10_000 * MB, freeBytes: 50 * MB },
        policy: budget(null, 200 * MB),
      }),
    );
    assert.deepEqual(releases(plan), ["1:disk-pressure"]);
  });

  it("never evicts what a live job owns or holds, and says it is over budget", () => {
    const owned = row({ id: "1", owner: job("42") });
    const held = kept("2", 5 * DAY, { holder: job("43") });
    const plan = planJanitor(
      input({
        resources: [owned, held],
        live: [job("42"), job("43")],
        measured: new Map([
          ["1", facts(200 * MB)],
          ["2", facts(200 * MB)],
        ]),
        roots: [workRoot(400 * MB)],
        policy: budget(100 * MB),
      }),
    );
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(warningCodes(plan), ["over-budget"]);
    assert.equal(plan.disk.acceptAgentJobs, false);
  });

  it("does nothing when within budget", () => {
    const idle = kept("1", 5 * DAY);
    const plan = planJanitor(
      input({
        resources: [idle],
        measured: new Map([["1", facts(100 * MB)]]),
        roots: [workRoot(100 * MB)],
        policy: budget(100 * MB, 10 * MB),
      }),
    );
    assert.deepEqual(plan.actions, []);
    assert.equal(plan.disk.acceptAgentJobs, true);
  });

  it("warns, and refuses agent jobs, when free space cannot be read", () => {
    const plan = planJanitor(input({ disk: null, policy: budget(null, 10 * MB) }));
    assert.deepEqual(warningCodes(plan), ["disk-unreadable"]);
    assert.deepEqual(plan.actions, [], "nothing is evicted on a guess");
    assert.equal(plan.disk.reason, "disk-unreadable");
  });

  it("counts orphans about to be swept toward relief", () => {
    const idle = kept("1", 5 * DAY);
    const orphan = entry(path.join(WORK, "crashed"), { bytes: 200 * MB });
    const plan = planJanitor(
      input({
        resources: [idle],
        measured: new Map([["1", facts(100 * MB)]]),
        roots: [listing("work", [orphan], { totalBytes: 300 * MB })],
        policy: budget(150 * MB),
      }),
    );
    assert.deepEqual(releases(plan), []);
    assert.deepEqual(removals(plan), ["crashed:orphan"]);
  });
});

describe("planJanitor: dependency store and removal order", () => {
  it("keeps the shared dependency store under its own quota, least recently used first", () => {
    const entry = (id: string, usedAgo: number) =>
      row({
        id,
        kind: "cache",
        locator: path.join(DEPS, `store-${id}`),
        owner: THIS_HOST,
        lastUsedAt: ago(usedAgo),
      });
    const plan = planJanitor(
      input({
        resources: [entry("1", DAY), entry("2", 3 * DAY), entry("3", 2 * DAY)],
        measured: new Map(["1", "2", "3"].map((id) => [id, facts(100 * MB)])),
        roots: [listing("deps", [], { managed: true })],
        policy: policy({
          cache: { maxIdleMs: null, maxTotalBytes: 10 * MB },
          depStore: { maxIdleMs: null, maxTotalBytes: 150 * MB },
        }),
      }),
    );
    assert.deepEqual(releases(plan), ["2:store-quota", "3:store-quota"]);
  });

  it("stops processes first, then removes credential files, then everything else", () => {
    const dead = job("41");
    const plan = planJanitor(
      input({
        resources: [
          row({ id: "1", kind: "workspace", owner: dead }),
          row({ id: "2", kind: "credential-file", owner: dead }),
          row({ id: "3", kind: "process", locator: "4242", owner: dead }),
          row({ id: "4", kind: "git-lock", owner: dead }),
        ],
      }),
    );
    assert.deepEqual(releases(plan), [
      "3:owner-gone",
      "2:owner-gone",
      "1:owner-gone",
      "4:owner-gone",
    ]);
  });

  it("releases an unpublished review from any host once its owner is gone", () => {
    const pending = row({
      id: "1",
      kind: "pending-review",
      locator: "octo-org/widgets#7:review-1",
      host: "worker-b",
      owner: job("41"),
    });
    assert.deepEqual(releases(planJanitor(input({ resources: [pending] }))), ["1:owner-gone"]);
  });
});
