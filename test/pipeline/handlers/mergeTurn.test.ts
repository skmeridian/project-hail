// Pull requests that change the same files merge one after the other.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { JobKind, NewJob } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { noticeJob } from "../../../src/pipeline/handlers/common.js";
import type { ConflictOrder } from "../../../src/pipeline/ordering/turn.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const MONA = { login: "mona", id: "u-mona" };
const HOUR = 60 * 60_000;

const told = (queued: RunReport["queued"], job?: RunReport["job"]) => ({
  says: job?.outcome?.reason === "gate-pass" ? "goes" : job?.outcome?.reason,
  wakes: queued
    .filter(({ dedupeKey }) => dedupeKey.endsWith(":run.merge:turn"))
    .map(({ threadKey }) => Number(threadKey?.split("#")[1]))
    .sort(),
  notices: queued.filter(({ kind }) => kind === "run.notice").length,
});

function scene(order: ConflictOrder = "overlap", ignored: readonly string[] = []) {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.order = { order, maxWaitMs: HOUR, ignores: (path) => ignored.includes(path) };
  const open = (...paths: string[]): PullRequest =>
    h.addOptedInPr({
      files: paths.map((path) => ({ path, status: "modified" })),
    });
  /** One job, with nothing left of the ones before it. */
  let latest: RunReport | null = null;
  const raw = async (job: NewJob) => {
    latest = await h.run(job);
    return told(latest.queued, latest.job);
  };
  const run = async (kind: JobKind, pr: PullRequest) => {
    for (const { threadKey } of await h.store.list({ states: ["queued"] })) {
      if (threadKey !== null) {
        await h.store.supersedeQueued(threadKey, "test", ["run.merge", "run.notice"]);
      }
    }
    const { headSha } = h.host.peekPr(pr.ref);
    return raw(h.jobFor(kind, pr.ref, { headSha }, "test"));
  };
  const look = async (pr: PullRequest) => {
    const key = h.threadKey(pr.ref);
    if ((await h.optIns.get(key)) === null) await h.optIns.open(key, h.clock.now().toISOString());
    return run("run.merge", pr);
  };
  /** It is closed, and the event about it arrives. Answers who is woken. */
  const close = async (pr: PullRequest) => {
    h.host.editPr(pr.ref, { state: "closed" });
    return (await run("pr.closed", pr)).wakes;
  };
  const last = (): RunReport => {
    assert.ok(latest !== null);
    return latest;
  };
  return {
    h,
    open,
    run,
    raw,
    last,
    look,
    close,
    says: async (pr: PullRequest) => (await look(pr)).says,
  };
}

type Scene = ReturnType<typeof scene>;

/** Every way out of the line, by what a person or Hail does. */
const WAYS: Readonly<Record<string, (s: Scene, a: PullRequest) => Promise<unknown>>> = {
  "closed by a person": (s, a) => s.close(a),
  "merged by a person": async (s, a) => {
    s.h.host.editPr(a.ref, { state: "merged" });
    return s.run("pr.closed", a);
  },
  "the label is gone": async (s, a) => {
    s.h.host.editPr(a.ref, { labels: [] });
    return s.run("pr.unlabeled", a);
  },
  "another base branch": (s, a) => {
    s.h.host.editPr(a.ref, { baseBranch: "next" });
    return s.run("pr.edited", a);
  },
  "a hold in the description": async (s, a) => {
    const { settings } = s.h;
    assert.ok(settings !== null);
    s.h.settings = { ...settings, holdMarkers: ["bot:hold-merge"] };
    s.h.host.editPr(a.ref, { body: "bot:hold-merge" });
    return s.run("pr.edited", a);
  },
  "a hold by command": async (s, a) => {
    const comment = s.h.host.addComment({ kind: "pr", ...a.ref }, MONA, "bot:hold");
    return s.raw(s.h.jobFor("comment", a.ref, { commentId: comment.id }, comment.id));
  },
  "a notice asks for a person": (s, a) =>
    s.raw(
      noticeJob(s.h.threadKey(a.ref), {
        ...{ kind: "gate-blocked", reason: "checks-red", detail: "invented" },
        head: a.headSha,
      }),
    ),
};

describe("the merge order", () => {
  for (const older of [true, false]) {
    it(`lets the one that was ready first go first: the ${older ? "older" : "newer"} one`, async () => {
      const s = scene();
      const pair = [s.open("a.ts", "b.ts"), s.open("b.ts")] as const;
      const [first, second] = older ? pair : [pair[1], pair[0]];
      assert.equal(await s.says(first), "goes");
      assert.deepEqual(await s.look(second), { says: "merge-turn", wakes: [], notices: 0 });
      assert.equal(await s.says(first), "goes", "the first never waits for the second");
      assert.deepEqual(s.h.host.callsTo("comments.post"), []);
      const { behind } = s.h.mergeLine.rows.get(s.h.threadKey(second.ref)) ?? {};
      assert.deepEqual([behind?.number, behind?.shared], [first.ref.number, true]);

      assert.deepEqual(await s.close(first), [second.ref.number]);
      assert.equal(await s.says(second), "goes");
      assert.deepEqual(await s.h.waits.list(s.h.threadKey(second.ref)), []);
    });
  }

  it("takes three in a row, without a circle", async () => {
    const s = scene();
    // Each shares a file with both others.
    const [a, b, c] = [s.open("x", "y"), s.open("y", "z"), s.open("z", "x")];
    assert.deepEqual(
      [await s.says(a), await s.says(b), await s.says(c)],
      ["goes", "merge-turn", "merge-turn"],
    );
    assert.deepEqual(await s.close(a), [b.ref.number, c.ref.number]);
    assert.deepEqual([await s.says(c), await s.says(b)], ["merge-turn", "goes"]);
    assert.deepEqual(await s.close(b), [c.ref.number]);
    assert.equal(await s.says(c), "goes");
  });

  it("follows the order a person gave, also for those that wait already, and without a circle", async () => {
    const s = scene();
    const [a, b, c] = [s.open("x"), s.open("x"), s.open("x")];
    for (const pr of [a, b, c]) await s.look(pr);
    s.h.mergeLine.given.set(s.h.threadKey(c.ref), 0);
    // `a` was in front and `c` waited for it. Whoever looks first, one goes.
    assert.deepEqual([await s.says(a), await s.says(b)], ["merge-turn", "merge-turn"]);
    assert.equal(await s.says(c), "goes");
    assert.deepEqual(await s.close(c), [a.ref.number, b.ref.number]);
    assert.deepEqual([await s.says(b), await s.says(a)], ["merge-turn", "goes"]);
  });

  for (const order of ["overlap", "off"] as const) {
    it(`does not merge what a person marked "not now", and lets the others go (${order})`, async () => {
      const s = scene(order);
      const [a, b] = [s.open("x"), s.open("x")];
      await s.look(a);
      await s.look(b);
      s.h.mergeLine.given.set(s.h.threadKey(a.ref), null);
      const look = await s.look(a);
      assert.deepEqual([look.says, look.notices], ["not-now", 0]);
      assert.deepEqual(look.wakes, order === "overlap" ? [b.ref.number] : []);
      assert.equal(await s.says(b), "goes");
      s.h.mergeLine.given.delete(s.h.threadKey(a.ref));
      assert.equal(await s.says(a), order === "overlap" ? "merge-turn" : "goes");
    });
  }

  it("tries again when it cannot tell whether a person said not now", async () => {
    const s = scene("off");
    const pr = s.open("x");
    s.h.mergeLine.notNow = () => Promise.reject(new TransientError("invented"));
    const { says } = await s.look(pr);
    assert.notEqual(says, "goes");
  });

  it("asks the code host nothing for one that is alone, and only for files when none is shared", async () => {
    const extra = async (others: number, gateReadsFiles: boolean): Promise<number[]> => {
      const count = async (order: ConflictOrder): Promise<number[]> => {
        const s = scene(order);
        s.h.stage.facts.rulesRead = () => gateReadsFiles;
        for (let n = 0; n < others; n += 1) await s.look(s.open(`other-${String(n)}.ts`));
        const pr = s.open("a.ts");
        const before = s.h.host.calls.length;
        assert.equal(await s.says(pr), "goes");
        const made = s.h.host.calls.slice(before);
        return [made.length, made.filter(({ op }) => op === "prs.files").length];
      };
      const [on, off] = [await count("overlap"), await count("off")];
      return on.map((n, at) => n - (off[at] ?? 0));
    };
    assert.deepEqual(await extra(0, false), [0, 0]);
    assert.deepEqual(await extra(1, true), [0, 0], "the gate read the files of both anyway");
    assert.deepEqual(await extra(1, false), [2, 2], "its own files and those of the other one");
  });

  it("does not count a file that the operator listed", async () => {
    const s = scene("overlap", ["CHANGELOG.md"]);
    const [a, b] = [s.open("a.ts", "CHANGELOG.md"), s.open("b.ts", "CHANGELOG.md")];
    assert.deepEqual([await s.says(a), await s.says(b)], ["goes", "goes"]);
  });

  it("skips the one in front after an hour, lets one go and not all, and tells the skipped one once", async () => {
    const s = scene();
    const [a, b, c] = [s.open("a.ts"), s.open("a.ts"), s.open("a.ts")];
    await s.look(a);
    s.h.clock.advance(HOUR / 2);
    assert.equal(await s.says(b), "merge-turn");
    assert.equal(await s.says(c), "merge-turn");
    const [wait] = await s.h.waits.list(s.h.threadKey(b.ref));
    assert.equal(wait?.expiresAt?.getTime(), s.h.clock.now().getTime() + HOUR / 2);
    s.h.clock.advance(HOUR / 2);
    // The last one asks first: the order is that of the waiting time all the same.
    const last = await s.look(c);
    assert.deepEqual([last.says, last.wakes], ["merge-turn", [a, b].map(({ ref }) => ref.number)]);
    assert.equal(await s.says(b), "goes");
    assert.equal(await s.says(c), "merge-turn");
    assert.deepEqual(s.h.host.callsTo("comments.post"), []);

    assert.equal(await s.says(a), "merge-turn", "it is behind the others now");
    s.h.clock.advance(HOUR / 4);
    await s.look(a);
    const posted = await s.h.host.comments.list({ kind: "pr", ...a.ref });
    assert.equal(posted.length, 1);
    assert.match(posted[0]?.body ?? "", /goes first[^]*others waited for it/u);
    assert.equal(s.h.host.callsTo("comments.post").length, 1);

    s.h.clock.advance(HOUR / 2);
    assert.equal(await s.says(c), "merge-turn", "the second one has its own hour");
    s.h.clock.advance(HOUR / 4);
    assert.equal(await s.says(c), "goes");
  });

  it("lets the hours of a row not add up: nobody waits longer than one hour for each before it", async () => {
    const s = scene();
    // Nobody ever merges, and nobody is woken: each looks only when its own wait is over.
    const row = [1, 2, 3, 4].map(() => s.open("a.ts"));
    const start = s.h.clock.now().getTime();
    const went = new Map<number, number>();
    const look = async (pr: PullRequest) => {
      if ((await s.says(pr)) !== "goes") return;
      went.set(pr.ref.number, (s.h.clock.now().getTime() - start) / HOUR);
    };
    for (const pr of row) await look(pr);
    for (let step = 0; step < 5 * 12; step += 1) {
      s.h.clock.advance(HOUR / 12);
      const due = await s.h.waits.takeExpired(s.h.clock.now(), 10);
      // The last one asks first, which is the worst order.
      for (const pr of row.toReversed()) {
        if (due.some(({ threadKey }) => threadKey === s.h.threadKey(pr.ref))) await look(pr);
      }
    }
    assert.deepEqual(
      row.map(({ ref }) => went.get(ref.number)),
      [0, 1, 2, 3],
    );
  });

  it("clears away one that waited and never asked again, and tells nobody", async () => {
    const s = scene();
    const [a, b, c] = [s.open("a.ts"), s.open("a.ts", "b.ts"), s.open("b.ts")];
    await s.look(a);
    await s.look(b);
    s.h.clock.advance(HOUR);
    assert.equal(await s.says(c), "merge-turn");
    s.h.clock.advance(HOUR);
    assert.equal(await s.says(c), "goes");
    await s.look(b);
    assert.deepEqual(s.h.host.callsTo("comments.post"), []);
  });

  it("is left without a look of its own by one that stops being on its way", async () => {
    for (const [name, way] of Object.entries(WAYS)) {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      await s.run("pr.synchronize", a);
      await s.look(a);
      assert.equal(await s.says(b), "merge-turn");
      await way(s, a);
      const { queued } = s.last();
      assert.deepEqual(told(queued).wakes, [b.ref.number], name);
      assert.equal(s.h.mergeLine.rows.has(s.h.threadKey(a.ref)), false, name);
      assert.equal(await s.says(b), "goes", name);
    }
  });

  it("wakes those behind also when the worker died between leaving the line and storing the jobs", async () => {
    for (const [name, way] of Object.entries(WAYS)) {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      await s.run("pr.synchronize", a);
      await s.look(a);
      assert.equal(await s.says(b), "merge-turn");
      const { mergeLine } = s.h;
      const leave = mergeLine.leave.bind(mergeLine);
      let died = 0;
      mergeLine.leave = async (threadKey) => {
        const left = await leave(threadKey);
        if ((died += 1) === 1) throw new TransientError("the worker died");
        return left;
      };
      await way(s, a);
      assert.equal(mergeLine.rows.has(s.h.threadKey(a.ref)), false, name);
      const { job } = s.last();
      assert.deepEqual([died, job.state], [1, "queued"], name);
      s.h.clock.advance(HOUR / 4);
      const { kind, threadKey, dedupeKey, payload } = job;
      await s.raw({ kind, threadKey, dedupeKey, payload });
      assert.deepEqual(told(s.last().queued).wakes, [b.ref.number], name);
    }
  });

  it("does not take the look of the one behind for its own next step", async () => {
    const own = async (waiting: boolean): Promise<string[]> => {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      await s.run("pr.synchronize", a);
      const { settings } = s.h;
      assert.ok(settings !== null);
      s.h.settings = { ...settings, holdMarkers: ["bot:hold-merge"], fixOnChangeRequest: true };
      await s.look(a);
      if (waiting) assert.equal(await s.says(b), "merge-turn");
      // Something carries it, so that only the request for changes can ask for a look.
      const [key, until] = [s.h.threadKey(a.ref), new Date(s.h.clock.now().getTime() + HOUR)];
      await s.h.waits.wait(key, a.headSha, "approvals-missing", ["label"], until, {
        onExpiry: "notice",
      });
      s.h.host.editPr(a.ref, { body: "bot:hold-merge" });
      s.h.host.addReview(a.ref, { author: MONA, state: "changes_requested", body: "Handle zero." });
      await s.run("review", a);
      return s
        .last()
        .queued.filter(({ kind, threadKey }) => kind === "run.merge" && threadKey === key)
        .map(({ dedupeKey }) => dedupeKey);
    };
    const alone = await own(false);
    assert.equal(alone.length, 1);
    assert.equal((await own(true)).length, 1);
  });

  it("still gets its own next step when a comment holds it and nothing else carries it", async () => {
    for (const waiting of [false, true]) {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      await s.run("pr.synchronize", a);
      await s.look(a);
      if (waiting) assert.equal(await s.says(b), "merge-turn");
      const key = s.h.threadKey(a.ref);
      const say = async (body: string) => {
        s.h.clock.advance(1_000);
        const { id } = s.h.host.addComment({ kind: "pr", ...a.ref }, MONA, body);
        return s.raw(s.h.jobFor("comment", a.ref, { commentId: id }, id));
      };
      const { settings } = s.h;
      assert.ok(settings !== null);
      const consent = { mode: "command", on: "bot:on", off: "bot:off" } as const;
      s.h.settings = { ...settings, consent };
      await say("bot:on");
      await s.h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      await s.h.waits.clear(key);
      await say("bot:hold");
      const own = s.last().queued.filter(({ threadKey }) => threadKey === key);
      assert.equal(own.length, 1, `somebody waits: ${String(waiting)}`);
    }
  });

  it("looks again by itself when nobody wakes it, and sees that the one in front is closed", async () => {
    const s = scene();
    const [a, b] = [s.open("a.ts"), s.open("a.ts")];
    await s.look(a);
    assert.equal(await s.says(b), "merge-turn");
    // Closed, and neither the event nor a crashed job ever took it out of the line.
    s.h.host.editPr(a.ref, { state: "closed" });
    s.h.clock.advance(HOUR);
    const due = await s.h.waits.takeExpired(s.h.clock.now(), 10);
    assert.deepEqual(
      due.map(({ threadKey, onExpiry }) => [threadKey, onExpiry]),
      [[s.h.threadKey(b.ref), "resume"]],
    );
    assert.equal(await s.says(b), "goes");
    assert.equal(s.h.mergeLine.rows.has(s.h.threadKey(a.ref)), false);
    assert.deepEqual(s.h.host.callsTo("comments.post"), []);
  });

  it("does not believe a place on its own: a hold nobody told the line about", async () => {
    const s = scene();
    const [a, b, c] = [s.open("a.ts"), s.open("a.ts"), s.open("a.ts")];
    await s.look(a);
    await s.look(b);
    await s.look(c);
    await s.h.holds.place(s.h.threadKey(a.ref), "h1", "invented", { id: "1", login: "mona" });
    const { says, wakes } = await s.look(b);
    assert.deepEqual([says, wakes], ["goes", [c.ref.number]]);
  });

  it("keeps the place of one whose checks run, and not of one that needs an approval", async () => {
    const s = scene();
    const [a, b] = [s.open("a.ts"), s.open("a.ts")];
    await s.look(a);
    s.h.world.checks = "pending";
    assert.deepEqual(await s.look(a), { says: "checks-pending", wakes: [], notices: 0 });
    s.h.world.checks = "green";
    assert.equal(await s.says(b), "merge-turn");
    s.h.world.checks = "missing";
    assert.deepEqual((await s.look(a)).wakes, [b.ref.number]);
    s.h.world.checks = "green";
    assert.equal(await s.says(b), "goes");
  });

  it("gives up the place of one whose check waits for a person", async () => {
    const s = scene();
    const [a, b] = [s.open("a.ts"), s.open("a.ts")];
    await s.look(a);
    assert.equal(await s.says(b), "merge-turn");
    const { facts } = s.h.stage;
    const checks = facts.checks.bind(facts);
    s.h.world.checks = "pending";
    s.h.stage.facts.checks = async (...asked) => ({
      ...(await checks(...asked)),
      awaitsPerson: true,
    });
    assert.deepEqual(await s.look(a), {
      says: "checks-pending",
      wakes: [b.ref.number],
      notices: 0,
    });
  });

  describe("an update that ended in a notice", () => {
    const LIMIT = { kind: "limit-parked", reason: "limit-max-rounds", detail: "invented" } as const;
    /** `a` was first; then its conflict, or a limit, ended in a notice at its commit. */
    const ended = async (how: "conflict" | "limit") => {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      const inLine = () => s.h.mergeLine.rows.has(s.h.threadKey(a.ref));
      await s.run("pr.synchronize", a);
      // A notice about something else came first at this commit.
      const other = {
        kind: "gate-blocked",
        reason: "approvals-missing",
        detail: "invented",
      } as const;
      await s.raw(noticeJob(s.h.threadKey(a.ref), { ...other, head: a.headSha }));
      s.h.host.setMergeability(a.ref, { conflicts: "conflicting" });
      assert.equal(await s.says(a), "conflict");
      assert.equal(inLine(), true, "the notice about something else does not count");
      assert.equal(await s.says(b), "merge-turn");
      if (how === "limit") {
        await s.raw(noticeJob(s.h.threadKey(a.ref), { ...LIMIT, head: a.headSha }));
      } else {
        const step = "run.resolve-conflict";
        await s.h.store.supersedeQueued(s.h.threadKey(a.ref), "test", [step]);
        await s.run(step, a);
        const notice = s.last().queued.find(({ kind }) => kind === "run.notice");
        assert.ok(notice !== undefined);
        assert.equal(notice.payload["reason"], "not-configured", "no agent settles it here");
        const { payload } = notice;
        await s.h.store.supersedeQueued(s.h.threadKey(a.ref), "test", ["run.notice"]);
        await s.raw({ kind: "run.notice", threadKey: notice.threadKey, dedupeKey: "n", payload });
      }
      assert.equal(inLine(), false);
      // The gate still names the step.
      assert.equal(await s.says(a), "conflict");
      assert.equal(inLine(), false, "it does not join again at this commit");
      assert.equal(await s.says(b), "goes");
      return { s, a, inLine };
    };

    for (const how of ["conflict", "limit"] as const) {
      it(`joins again with a new commit (${how})`, async () => {
        const { s, a, inLine } = await ended(how);
        s.h.host.pushHead(a.ref);
        await s.run("pr.synchronize", a);
        await s.look(a);
        assert.equal(inLine(), true);
      });

      it(`joins again when a person settled it and asks for a retry (${how})`, async () => {
        const { s, a, inLine } = await ended(how);
        s.h.clock.advance(60_000);
        const { id } = s.h.host.addComment({ kind: "pr", ...a.ref }, MONA, "bot:retry");
        await s.raw(s.h.jobFor("comment", a.ref, { commentId: id }, id));
        await s.look(a);
        assert.equal(inLine(), true);
      });
    }
  });

  it("never calls a read unreadable that fails for the moment, so such a one keeps its place", async () => {
    const reads = async () => {
      const s = scene();
      const a = s.open("a.ts");
      await s.look(a);
      const before = s.h.host.calls.length;
      await s.look(a);
      return new Set(s.h.host.calls.slice(before).map(({ op }) => op));
    };
    const ops = [...(await reads())];
    assert.ok(ops.length > 5, ops.join());
    let left = 0;
    for (const op of ops) {
      for (const how of ["transient", "rate_limited", "forbidden"] as const) {
        const s = scene();
        const [a, b] = [s.open("a.ts"), s.open("a.ts")];
        await s.look(a);
        assert.equal(await s.says(b), "merge-turn");
        s.h.host.fail(op, how);
        await s.look(a);
        const { job } = s.last();
        const why = JSON.stringify([op, how, job.state, job.outcome]);
        const inLine = s.h.mergeLine.rows.has(s.h.threadKey(a.ref));
        if (how === "forbidden") {
          left += inLine ? 0 : 1;
          continue;
        }
        assert.doesNotMatch(why, /unreadable/u);
        assert.equal(inLine, true, why);
      }
    }
    assert.ok(left > 0, "a missing permission gives the place up");
  });

  it("wakes those behind when the one in front gets a new commit, or has to be fixed", async () => {
    const s = scene();
    const [a, b] = [s.open("a.ts"), s.open("a.ts")];
    await s.run("pr.synchronize", a);
    await s.look(a);
    await s.look(b);
    s.h.host.pushHead(a.ref);
    assert.deepEqual((await s.run("pr.synchronize", a)).wakes, [b.ref.number]);
    s.h.world.checks = "red";
    const left = await s.look(a);
    assert.notEqual(left.says, "goes");
    assert.deepEqual(left.wakes, [b.ref.number]);
    s.h.world.checks = "green";
    assert.equal(await s.says(b), "goes");
  });

  it("compares with the files of the new commit, not with those of the old one", async () => {
    const s = scene();
    const [a, b] = [s.open("a.ts"), s.open("a.ts")];
    await s.run("pr.synchronize", a);
    await s.look(a);
    assert.equal(await s.says(b), "merge-turn");
    s.h.host.pushHead(a.ref);
    s.h.host.setFiles(a.ref, [{ path: "c.ts", status: "modified" }]);
    await s.run("pr.synchronize", a);
    assert.equal(await s.says(b), "goes");
  });

  it("passes one that has another base branch by now, or is not opted in", async () => {
    for (const gone of ["base", "opt-in"]) {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      await s.look(a);
      assert.equal(await s.says(b), "merge-turn");
      if (gone === "base") s.h.host.editPr(a.ref, { baseBranch: "next" });
      else await s.h.optIns.close(s.h.threadKey(a.ref));
      assert.equal(await s.says(b), "goes", gone);
    }
  });

  it("makes all take turns with `serial`, and none with `off`, in `manual` or in shadow mode", async () => {
    const second = async (s: ReturnType<typeof scene>, ...paths: string[]) => {
      await s.look(s.open("a.ts"));
      return s.says(s.open(...paths));
    };
    assert.equal(await second(scene("serial"), "b.ts"), "merge-turn");
    assert.equal(await second(scene("off"), "a.ts"), "goes");
    const manual = scene();
    manual.h.mergeConfig = { ...manual.h.mergeConfig, mode: "manual" };
    assert.equal(await second(manual, "a.ts"), "goes");
    const shadow = scene();
    shadow.h.mode = "shadow";
    assert.equal(await second(shadow, "a.ts"), "goes");
  });

  describe("when the one in front cannot be looked at", () => {
    /** `a` is in front of `b`, and each look at it fails in this way, until `works` is called. */
    const failing = async (op: "prs.get" | "prs.files", kind: "transient" | "forbidden") => {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("a.ts")];
      const front = s.h.threadKey(a.ref);
      await s.look(a);
      // Its files have to be read again as well.
      await s.h.mergeLine.forgetPaths(front);
      const active = s.h.holds.active.bind(s.h.holds);
      let broken = true;
      // The look asks for its holds right before it reads it from the code host.
      s.h.holds.active = (threadKey) => {
        if (broken && threadKey === front) s.h.host.fail(op, kind, { times: 1 });
        return active(threadKey);
      };
      const looksAgainIn = async (): Promise<number> => {
        const [wait] = await s.h.waits.list(s.h.threadKey(b.ref));
        return (wait?.expiresAt?.getTime() ?? NaN) - s.h.clock.now().getTime();
      };
      const works = (): void => {
        broken = false;
      };
      return { s, a, b, looksAgainIn, works };
    };

    for (const op of ["prs.get", "prs.files"] as const) {
      it(`waits and looks again soon after a fault that passes (${op})`, async () => {
        const { s, a, b, looksAgainIn, works } = await failing(op, "transient");
        assert.equal(await s.says(b), "merge-turn");
        assert.equal(await looksAgainIn(), 5 * 60_000);
        assert.ok(s.h.events().includes("merge-line.unreadable.warn"));
        works();
        await s.close(a);
        assert.equal(await s.says(b), "goes");
      });

      it(`waits no longer than the time one may take when the fault stays (${op})`, async () => {
        const { s, b, looksAgainIn } = await failing(op, "transient");
        assert.equal(await s.says(b), "merge-turn");
        s.h.clock.advance(HOUR - 60_000);
        await s.h.waits.clear(s.h.threadKey(b.ref));
        assert.equal(await s.says(b), "merge-turn");
        assert.equal(await looksAgainIn(), 60_000, "never past the end of the turn");
        s.h.clock.advance(60_000);
        assert.equal(await s.says(b), "goes");
      });
    }

    it("counts it as in front for its whole time when it cannot be read for good", async () => {
      const { s, b, looksAgainIn } = await failing("prs.get", "forbidden");
      assert.equal(await s.says(b), "merge-turn");
      assert.equal(await looksAgainIn(), HOUR);
      s.h.clock.advance(HOUR);
      assert.equal(await s.says(b), "goes");
    });

    it("waits also when its own files cannot be read just now", async () => {
      const s = scene();
      const [a, b] = [s.open("a.ts"), s.open("b.ts")];
      await s.look(a);
      // No rule asks for the files, so the order reads them itself.
      s.h.stage.facts.rulesRead = () => false;
      s.h.host.fail("prs.files", "transient", { times: 1 });
      assert.equal(await s.says(b), "merge-turn");
      assert.equal(await s.says(b), "goes", "they share no file");
    });
  });

  it("goes ahead when the line cannot be read", async () => {
    const s = scene();
    s.h.mergeLine.join = () => Promise.reject(new Error("no database"));
    assert.equal(await s.says(s.open("a.ts")), "goes");
    assert.ok(s.h.events().includes("merge-line.unreadable.warn"));
  });
});
