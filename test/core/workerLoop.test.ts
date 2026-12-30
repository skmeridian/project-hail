import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HEAVY_KINDS } from "../../src/core/types.js";
import type { ClaimedJob, JobKind, WorkerMode } from "../../src/core/types.js";
import { LONG_START_WINDOW_MS, startClaimLoop } from "../../src/core/workerLoop.js";
import type { ClaimHold, ClaimLoopDeps, LongLoad, WorkerCaps } from "../../src/core/workerLoop.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { claimedJob, deferred, flush } from "./support.js";
import type { Deferred } from "./support.js";

const POLL = 1000;

/** A scripted queue: jobs are handed out in order, skipping excluded kinds. */
function rig(
  mode: WorkerMode,
  queue: ClaimedJob[],
  extra: Partial<ClaimLoopDeps> = {},
  initialCaps: WorkerCaps = { total: null, long: null },
) {
  const clock = new FakeClock();
  const log = new MemoryLogger();
  const running = new Map<string, Deferred<void>>();
  const excludes: (readonly JobKind[])[] = [];
  const state = { caps: initialCaps, claims: 0 };
  const loop = startClaimLoop(
    {
      claim: (excludeKinds) => {
        state.claims += 1;
        excludes.push(excludeKinds);
        const index = queue.findIndex((entry) => !excludeKinds.includes(entry.job.kind));
        return Promise.resolve(index < 0 ? null : (queue.splice(index, 1)[0] ?? null));
      },
      runJob: (claimed) => {
        const gate = deferred<void>();
        running.set(claimed.job.id, gate);
        return gate.promise;
      },
      caps: () => state.caps,
      clock,
      log,
      ...extra,
    },
    { mode, pollMs: POLL },
  );
  const finish = async (id: string): Promise<void> => {
    const gate = running.get(id);
    assert.ok(gate !== undefined, `job ${id} is not running`);
    running.delete(id);
    gate.resolve();
    await flush();
  };
  return { clock, log, loop, queue, running, excludes, state, finish };
}

describe("claim loop modes", () => {
  it("once: claims one job, runs it to its end and stops", async () => {
    const r = rig("once", [claimedJob("1", "comment", 1), claimedJob("2", "comment", 2)]);
    await flush();
    assert.deepEqual([...r.running.keys()], ["1"]);
    let settled = false;
    void r.loop.done.then(() => (settled = true));
    await flush();
    assert.equal(settled, false, "done must wait for the in-flight job");
    await r.finish("1");
    assert.deepEqual(await r.loop.done, { end: "once", claimed: 1 });
    assert.equal(r.queue.length, 1);
  });

  it("once: reports idle when nothing is runnable", async () => {
    const r = rig("once", []);
    assert.deepEqual(await r.loop.done, { end: "idle", claimed: 0 });
  });

  it("drain: runs until nothing is runnable and nothing is in flight, then exits", async () => {
    const r = rig("drain", [claimedJob("1", "comment", 1), claimedJob("2", "comment", 2)]);
    await flush();
    assert.deepEqual([...r.running.keys()], ["1", "2"]);
    // A follow-up job appears while the first two run; drain must pick it up.
    r.queue.push(claimedJob("3", "run.merge", 1));
    await r.finish("1");
    assert.ok(r.running.has("3"));
    await r.finish("2");
    await r.finish("3");
    assert.deepEqual(await r.loop.done, { end: "drained", claimed: 3 });
    assert.equal(r.clock.pendingTimers, 0);
  });

  it("drain: does not trust an empty claim during which the last job ended", async () => {
    const answers: Deferred<ClaimedJob | null>[] = [];
    const r = rig("drain", [], {
      claim: () => {
        const answer = deferred<ClaimedJob | null>();
        answers.push(answer);
        return answer.promise;
      },
    });
    await flush();
    answers[0]?.resolve(claimedJob("1", "comment", 1));
    await flush();
    assert.equal(answers.length, 2, "the loop asks for more while job 1 runs");
    // Job 1 ends and queues its next step. Then the claim answers with what it saw before that.
    await r.finish("1");
    answers[1]?.resolve(null);
    await flush();
    answers[2]?.resolve(claimedJob("2", "run.notice", 1));
    await flush();
    assert.ok(r.running.has("2"), "the next step is run by the same drain");
    await r.finish("2");
    for (const answer of answers) answer.resolve(null);
    await flush();
    for (const answer of answers) answer.resolve(null);
    assert.deepEqual(await r.loop.done, { end: "drained", claimed: 2 });
  });

  it("loop: keeps polling an empty queue and picks up work that arrives later", async () => {
    const r = rig("loop", []);
    await flush();
    assert.equal(r.state.claims, 1);
    r.clock.advance(POLL);
    await flush();
    assert.equal(r.state.claims, 2);
    r.queue.push(claimedJob("1", "comment"));
    r.clock.advance(POLL);
    await flush();
    assert.ok(r.running.has("1"));
    r.loop.stop();
    await r.finish("1");
    assert.deepEqual(await r.loop.done, { end: "stopped", claimed: 1 });
  });

  it("loop: closes the long lane for changed settings, keeps short work, then drains", async () => {
    let changed = false;
    const r = rig(
      "loop",
      [claimedJob("1", "run.scan"), claimedJob("2", "run.scan"), claimedJob("3", "comment")],
      { siteSettingsChanged: () => Promise.resolve(changed) },
      { total: null, long: 1 },
    );
    await flush();
    assert.deepEqual([...r.running.keys()].sort(), ["1", "3"]);
    changed = true;
    r.clock.advance(15_000);
    await flush();
    assert.deepEqual([...r.running.keys()].sort(), ["1", "3"]);
    assert.ok(r.excludes.at(-1)?.includes("run.scan"));
    await r.finish("1");
    await r.finish("3");
    assert.deepEqual(await r.loop.done, { end: "drain-requested", claimed: 2 });
  });

  it("once and drain do not look at website settings", async () => {
    let looks = 0;
    const once = rig("once", [claimedJob("1", "comment")], {
      siteSettingsChanged: () => {
        looks += 1;
        return Promise.resolve(true);
      },
    });
    await flush();
    await once.finish("1");
    await once.loop.done;
    const drain = rig("drain", [], {
      siteSettingsChanged: () => {
        looks += 1;
        return Promise.resolve(true);
      },
    });
    await drain.loop.done;
    assert.equal(looks, 0);
  });
});

describe("claim loop caps", () => {
  it("never runs more jobs at once than the total cap, and notices a raised cap within a poll", async () => {
    const jobs = [1, 2, 3].map((n) => claimedJob(String(n), "comment", n));
    const r = rig("loop", jobs, {}, { total: 2, long: null });
    await flush();
    assert.equal(r.running.size, 2);
    const claimsAtCap = r.state.claims;
    r.clock.advance(POLL);
    await flush();
    assert.equal(r.state.claims, claimsAtCap, "no claim is attempted while at the cap");
    r.state.caps = { total: 3, long: null };
    r.clock.advance(POLL);
    await flush();
    assert.equal(r.running.size, 3);
    r.loop.stop();
    for (const id of ["1", "2", "3"]) await r.finish(id);
    await r.loop.done;
  });

  it("claims again as soon as a job ends, without waiting for the poll", async () => {
    const r = rig(
      "loop",
      [claimedJob("1", "comment", 1), claimedJob("2", "comment", 2)],
      {},
      { total: 1, long: null },
    );
    await flush();
    assert.deepEqual([...r.running.keys()], ["1"]);
    await r.finish("1");
    assert.deepEqual([...r.running.keys()], ["2"]);
    r.loop.stop();
    await r.finish("2");
    await r.loop.done;
  });

  it("a full long lane excludes only long kinds, so short jobs still flow", async () => {
    const r = rig(
      "loop",
      [
        claimedJob("1", "run.scan", 1),
        claimedJob("2", "run.internal-review", 2),
        claimedJob("3", "comment", 3),
      ],
      {},
      { total: null, long: 1 },
    );
    await flush();
    assert.deepEqual([...r.running.keys()], ["1", "3"]);
    assert.deepEqual([...(r.excludes.at(-1) ?? [])].sort(), [...HEAVY_KINDS].sort());
    await r.finish("1");
    assert.ok(r.running.has("2"), "the long lane reopens when its job ends");
    r.loop.stop();
    await r.finish("2");
    await r.finish("3");
    await r.loop.done;
  });

  it("a total cap of zero pauses a loop worker and ends a drain worker as paused", async () => {
    const paused = rig("loop", [claimedJob("1", "comment")], {}, { total: 0, long: null });
    await flush();
    paused.clock.advance(POLL * 3);
    await flush();
    assert.equal(paused.state.claims, 0);
    paused.loop.stop();
    await paused.loop.done;

    const drain = rig("drain", [claimedJob("1", "comment")], {
      caps: () => ({ total: 0, long: null }),
    });
    assert.deepEqual(await drain.loop.done, { end: "paused", claimed: 0 });
  });

  it("keeps the last good caps when reading them fails", async () => {
    let fail = false;
    const r = rig("loop", [claimedJob("1", "comment", 1), claimedJob("2", "comment", 2)], {
      caps: () => {
        if (fail) throw new Error("config unreadable");
        return { total: 1, long: null };
      },
    });
    await flush();
    fail = true;
    r.clock.advance(POLL);
    await flush();
    assert.equal(r.running.size, 1, "an unreadable cap must not lift the cap");
    assert.ok(r.log.names().includes("worker.caps.error"));
    r.loop.stop();
    await r.finish("1");
    await r.loop.done;
  });
});

describe("claim loop holds, drains and failures", () => {
  it("holds only heavy jobs while the gate says so, and only once one is running", async () => {
    let hold: ClaimHold = { hold: true, reason: "low-memory" };
    const seen: LongLoad[] = [];
    const queue = [
      claimedJob("1", "run.fixer", 1),
      claimedJob("2", "run.measure", 2),
      claimedJob("3", "comment", 3),
    ];
    const r = rig("loop", queue, {
      holdLongClaims: (load) => {
        seen.push(load);
        return hold;
      },
    });
    await flush();
    assert.deepEqual([...r.running.keys()], ["1", "3"], "the short job is not held back");
    assert.deepEqual(seen[0], { running: 1, starting: 1 });
    r.clock.advance(LONG_START_WINDOW_MS);
    await flush();
    assert.equal(r.running.size, 2);
    assert.deepEqual(seen.at(-1), { running: 1, starting: 0 });
    assert.equal(r.log.names().filter((name) => name === "worker.claim.hold").length, 1);
    hold = { hold: false };
    r.clock.advance(POLL);
    await flush();
    assert.deepEqual([...r.running.keys()], ["1", "3", "2"]);
    assert.ok(r.log.names().includes("worker.claim.resume"));
    r.loop.stop();
    for (const id of ["1", "2", "3"]) await r.finish(id);
    await r.loop.done;
  });

  it("fails closed when the gate throws: no second agent job, short jobs still run", async () => {
    let broken = true;
    const queue = [
      claimedJob("1", "run.fixer", 1),
      claimedJob("2", "run.fixer", 2),
      claimedJob("3", "comment", 3),
    ];
    const r = rig("loop", queue, {
      holdLongClaims: () => {
        if (broken) throw new Error("probe crashed");
        return { hold: false };
      },
    });
    await flush();
    assert.deepEqual([...r.running.keys()], ["1", "3"]);
    assert.ok(r.log.names().includes("worker.claim.gate.error"));
    broken = false;
    r.clock.advance(POLL);
    await flush();
    assert.equal(r.running.size, 3);
    r.loop.stop();
    for (const id of ["1", "2", "3"]) await r.finish(id);
    await r.loop.done;
  });

  it("passes hot-read excluded kinds to the claim", async () => {
    const r = rig("once", [claimedJob("1", "run.fixer"), claimedJob("2", "comment", 2)], {
      excludeKinds: () => ["run.fixer"],
    });
    await flush();
    assert.deepEqual([...r.running.keys()], ["2"]);
    await r.finish("2");
    await r.loop.done;
  });

  it("stops claiming on requestDrain and lets in-flight jobs finish", async () => {
    const r = rig("loop", [claimedJob("1", "comment", 1)]);
    await flush();
    r.queue.push(claimedJob("2", "comment", 2));
    r.loop.requestDrain();
    await flush();
    assert.ok(!r.running.has("2"));
    await r.finish("1");
    assert.deepEqual(await r.loop.done, { end: "drain-requested", claimed: 1 });
  });

  it("polls the drain request before every claim and ignores an unreadable one", async () => {
    let answer: () => boolean = () => {
      throw new Error("store unreachable");
    };
    const r = rig("loop", [], { drainRequested: () => answer() });
    await flush();
    assert.equal(r.state.claims, 1, "an unreadable drain request does not stop the worker");
    assert.ok(r.log.names().includes("worker.drain.error"));
    answer = () => true;
    r.queue.push(claimedJob("1", "comment"));
    r.clock.advance(POLL);
    assert.deepEqual(await r.loop.done, { end: "drain-requested", claimed: 0 });
    assert.equal(r.queue.length, 1);
  });

  it("survives a claim error in loop mode and reports it in drain mode", async () => {
    let fail = true;
    const queue = [claimedJob("1", "comment")];
    const claim = (): Promise<ClaimedJob | null> =>
      fail ? Promise.reject(new Error("db down")) : Promise.resolve(queue.shift() ?? null);
    const r = rig("loop", [], { claim });
    await flush();
    assert.ok(r.log.names().includes("claim.error"));
    fail = false;
    r.clock.advance(POLL);
    await flush();
    assert.ok(r.running.has("1"));
    r.loop.stop();
    await r.finish("1");
    await r.loop.done;

    const drain = rig("drain", [], { claim: () => Promise.reject(new Error("db down")) });
    assert.deepEqual(await drain.loop.done, { end: "claim-error", claimed: 0 });
  });

  it("is not killed by a job runner that rejects", async () => {
    const r = rig("drain", [claimedJob("1", "comment", 1), claimedJob("2", "comment", 2)], {
      runJob: (claimed) =>
        claimed.job.id === "1" ? Promise.reject(new Error("bug")) : Promise.resolve(),
    });
    assert.deepEqual(await r.loop.done, { end: "drained", claimed: 2 });
    assert.equal(r.log.names().filter((name) => name === "job.crash").length, 1);
  });

  it("stops claiming at the deadline and still finishes what it started", async () => {
    const clockStart = new Date("2026-01-01T00:00:00.000Z").getTime();
    const clock = new FakeClock();
    const queue = [claimedJob("1", "comment", 1)];
    const gate = deferred<void>();
    const loop = startClaimLoop(
      {
        claim: () => Promise.resolve(queue.shift() ?? null),
        runJob: () => gate.promise,
        caps: () => ({ total: 1, long: null }),
        clock,
        log: new MemoryLogger(),
      },
      { mode: "drain", pollMs: POLL, claimUntil: new Date(clockStart + 2500) },
    );
    await flush();
    queue.push(claimedJob("2", "comment", 2));
    clock.advance(POLL * 3);
    await flush();
    gate.resolve();
    assert.deepEqual(await loop.done, { end: "deadline", claimed: 1 });
    assert.equal(queue.length, 1);
  });
});
