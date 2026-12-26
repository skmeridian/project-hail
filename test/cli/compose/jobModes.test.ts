// A worker that started with a live repository, and the configuration file that takes the
// repository down to shadow mode while the worker runs. The handlers, the write guard and the
// mode source are the real ones; the code host, the stores and the agent are fakes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { followStops } from "../../../src/cli/compose/configNow.js";
import { composeForges } from "../../../src/cli/compose/forges.js";
import { grantOf } from "../../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../../src/cli/compose/jobModes.js";
import { decideForJob, lastLookOf } from "../../../src/cli/compose/lastLooks.js";
import { composeSecrets } from "../../../src/cli/compose/secrets.js";
import { parseConfig } from "../../../src/config/parse.js";
import { splitOutcome } from "../../../src/core/followUps.js";
import { RunnersPausedError, TransientError } from "../../../src/core/types.js";
import type {
  Handler,
  Job,
  JobKind,
  JsonObject,
  NewJob,
  RepoOwnership,
} from "../../../src/core/types.js";
import type { HandlerDeps } from "../../../src/pipeline/handlers/deps.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import { mergeHandler } from "../../../src/pipeline/handlers/merge.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { noticeHandler } from "../../../src/pipeline/handlers/notice.js";
import { diffHash } from "../../../src/pipeline/handlers/reviewedBase.js";
import { RUN_LOOK_MS } from "../../../src/pipeline/handlers/runWatch.js";
import { REVIEW_POST_EFFECT } from "../../../src/pipeline/handlers/reviewPost.js";
import { unpushedReviewJob } from "../../../src/pipeline/handlers/shadowLoop.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeConfigFiles } from "../../fakes/configFiles.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { createStageHarness } from "../../pipeline/handlers/stageHarness.js";
import { answer, THREAD, world } from "../../pipeline/handlers/support.js";
import type { World } from "../../pipeline/handlers/support.js";
import { memoryFetch } from "../support.js";

const REPO = { forgeId: "main", slug: "octo-org/widgets" };
const TOKEN = "invented-bot-credential-value";
/** What the file says about the repository; `gone`: nothing. */
type Mode = "live" | "shadow" | "off" | "gone";

const fileOf = (mode: Mode): string =>
  JSON.stringify(
    minimal({
      secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
      forges: {
        main: {
          ...{ kind: "github", auth: { type: "token", token: "${secret:bot}" }, bot_id: "4000" },
          webhook: { enabled: false },
          polling: { enabled: true },
        },
      },
      repos: mode === "gone" ? { "octo-org/gadgets": {} } : { [REPO.slug]: { mode } },
    }),
  );

/** The modes of a process that started with `first`, and the file a person edits. */
function modesFrom(first: Mode) {
  const file = { text: fileOf(first), reads: 0, onRead: (): void => undefined };
  const log = new MemoryLogger();
  const config = parseConfig(JSON.parse(file.text));
  const readText = (): Promise<string> => {
    file.reads += 1;
    file.onRead();
    return Promise.resolve(file.text);
  };
  const origin = { kind: "file", path: "hail.config.yaml", chosenBy: "option" } as const;
  const warn = (): void => undefined;
  const modes = new JobModes(
    config,
    followStops(
      config,
      { origin, files: { readText }, clock: { sleep: () => Promise.resolve() } },
      { log, warn },
    ),
    log,
  );
  const set = (mode: Mode): void => void (file.text = fileOf(mode));
  const owner: RepoOwnership = {
    ...{ repoId: "repo:11", instanceId: "hail-a", epoch: 1 },
    share: { process: "process-1", since: "1" },
    ...{ claimedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) },
  };
  /** What composition decides ownership from; the lease is held throughout. */
  const input = {
    ...{ config, configNow: modes.current.reread, modes, instanceId: "hail-a" },
    forges: { ids: () => ["main"] },
    identities: { leaseKeyOf: () => "repo:11" },
    ownership: { owner: () => Promise.resolve(owner) },
  };
  return { modes, config, file, log, set, input, mayAct: () => grantOf(input, REPO) };
}

/** For jobs that are no last look at a given-up repository. */
const never = (): Promise<boolean> => Promise.resolve(false);

/** Lets a harness take its mode from `modes`, as the composed write guard does. */
function follow(harness: { mode: string }, modes: JobModes): void {
  Object.defineProperty(harness, "mode", { get: () => modes.of(REPO) });
}

const PASS = answer((request) => ({
  ...{ verdict: "pass", head: request.headSha, summary: "Looks right.", findings: [] },
}));

function reviewing(first: Mode) {
  const m = modesFrom(first);
  const w: World = world();
  follow(w.harness, m.modes);
  const deps: HandlerDeps = {
    ...w.deps,
    mayAct: m.mayAct,
    modeHolds: (repo) => m.modes.holds(repo),
  };
  const step = createReviewHandler(deps);
  const run = (payload = {}) =>
    m.modes.pinned(step, never)(w.context("run.internal-review", payload));
  const would = () => w.log.events.filter(({ name }) => name === "effect.would").length;
  // One post for each commit and reviewed diff.
  const posts = async () => {
    const diff = diffHash(await w.host.prs.diff(w.pr)).slice(0, 16);
    return w.effects.get(THREAD, REVIEW_POST_EFFECT, `${w.head()}:${diff}`);
  };
  return { ...m, w, run, would, posts };
}

describe("live at the start, shadow in the file while a job runs", () => {
  it("between a review and its posting: nothing is sent, and the job starts over in shadow mode", async () => {
    const s = reviewing("live");
    s.w.agents.script((runner, request) => {
      s.set("shadow");
      return PASS(runner, request);
    }, PASS);
    await assert.rejects(s.run(), RunnersPausedError);
    assert.deepEqual([s.w.host.writes(), s.would()], [[], 0]);
    assert.equal(await s.posts(), null, "nothing says that the review was posted");
    assert.deepEqual(
      s.log.events.filter(({ name }) => name === "repo.mode-changed").map(({ fields }) => fields),
      [{ repo: REPO.slug, from: "live", to: "shadow" }],
    );

    await s.run();
    assert.deepEqual(s.w.host.writes(), []);
    assert.ok(s.would() > 0, "now it is a job of shadow mode");
    assert.equal((await s.posts())?.detail?.["shadow"], true);
  });

  it("at any moment: nothing is sent after it, and only what was sent is on record as sent", async () => {
    let moments = 0;
    let sentFirst = 0;
    for (let after = 1; after < 100; after += 1) {
      const s = reviewing("live");
      s.w.agents.script(PASS, PASS);
      let sent: number | null = null;
      s.file.onRead = () => {
        if (s.file.reads !== after || sent !== null) return;
        s.set("shadow");
        sent = s.w.host.writes().length;
      };
      let ended = false;
      await s.run().then(
        () => (ended = true),
        (error: unknown) => {
          assert.ok(error instanceof RunnersPausedError, `${String(after)}: ${String(error)}`);
        },
      );
      if (sent === null) break;
      moments += 1;
      assert.equal(s.w.host.writes().length, sent, `a write after read ${String(after)}`);
      const row = await s.posts();
      if (after === 1) {
        // Changed before the job knew its mode: it is a job of shadow mode as a whole.
        assert.deepEqual([ended, row?.detail?.["shadow"]], [true, true]);
        continue;
      }
      assert.equal(s.would(), 0, "a job that was told live never pretends");
      assert.equal(row?.state === "confirmed", s.w.posted().length === 1, String(after));
      assert.notEqual(row?.detail?.["shadow"], true);
      if (ended) sentFirst += 1;

      // The job of shadow mode that follows leaves no attempt open, and says which it was.
      // One that may have been sent is looked for twice, some time apart.
      if (row?.state === "attempted") {
        await assert.rejects(s.run(), RunnersPausedError);
        s.w.clock.advance(45_000);
      }
      await s.run();
      const settled = await s.posts();
      assert.equal(s.w.host.writes().length, sent, String(after));
      assert.deepEqual(
        [settled?.state, settled?.detail?.["shadow"] === true],
        ["confirmed", s.w.posted().length === 0],
        String(after),
      );
    }
    assert.ok(moments >= 4, `only ${String(moments)} moments were tried`);
    assert.ok(sentFirst < moments, "no moment stopped the job");
  });

  it("between a write and its record: the job of shadow mode reads that it arrived", async () => {
    const s = reviewing("live");
    s.w.agents.script(PASS, PASS);
    const confirm = s.w.effects.confirm.bind(s.w.effects);
    s.w.effects.confirm = async (...args) => {
      if (args[1] !== REVIEW_POST_EFFECT) return confirm(...args);
      s.w.effects.confirm = confirm;
      s.set("shadow");
      throw new TransientError("the database is away");
    };
    await assert.rejects(s.run(), TransientError);
    assert.deepEqual([s.w.posted().length, (await s.posts())?.state], [1, "attempted"]);
    const { length } = s.w.host.writes();

    await s.run();
    const row = await s.posts();
    assert.deepEqual([row?.state, row?.detail?.["shadow"]], ["confirmed", undefined]);
    s.set("live");
    await s.run();
    assert.equal(s.w.host.writes().length, length, "sent once in all");
  });

  it("between a merge and its record: the job of shadow mode records the merge as a real one", async () => {
    const m = modesFrom("live");
    const off = { internal: "off", external: "off" } as const;
    const h = createStageHarness(
      { stages: off },
      () => ({ mayAct: m.mayAct }),
      (stage) => ({
        "run.merge": () => m.modes.pinned(gateHandler(stage(), mergeHandler(stage())), never),
      }),
    );
    follow(h, m.modes);
    const pr = h.addOptedInPr();
    await h.run(h.jobFor("pr.labeled", pr.ref));
    const key = h.threadKey(pr.ref);
    const look = async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      return h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "again"));
    };
    const row = () => h.effects.get(key, MERGE_EFFECT, pr.headSha);
    const confirm = h.effects.confirm.bind(h.effects);
    h.effects.confirm = async (...args) => {
      if (args[1] !== MERGE_EFFECT) return confirm(...args);
      h.effects.confirm = confirm;
      m.set("shadow");
      throw new TransientError("the database is away");
    };
    await look();
    assert.deepEqual([h.host.peekPr(pr.ref).state, (await row())?.state], ["merged", "attempted"]);
    const { length } = h.host.writes();
    h.clock.advance(60_000);
    await look();
    const settled = await row();
    assert.deepEqual(
      [settled?.state, settled?.detail?.["state"], settled?.detail?.["shadow"]],
      ["confirmed", "merged", undefined],
    );
    assert.equal(h.host.writes().length, length);
  });

  it("the check before a request stands alone, for a write nobody asked ownership for", async () => {
    const m = modesFrom("live");
    const net = memoryFetch();
    const secrets = composeSecrets(m.config, {
      ...{ env: { HAIL_BOT_CREDENTIAL: TOKEN }, files: new FakeConfigFiles() },
      now: () => new Date(0),
    });
    const log = new MemoryLogger();
    const clock = new FakeClock();
    const forges = await composeForges(
      m.config,
      { secrets, fetch: net.fetch, clock, log },
      m.modes.of,
    );
    const post = () =>
      forges.get("main").comments.post({ kind: "pr", repo: REPO, number: 7 }, "hello");
    const ctx = world().context("run.notice");
    const job = m.modes.pinned(async () => {
      assert.equal(m.modes.of(REPO), "live");
      m.set("shadow");
      await post();
      return { kind: "done", summary: "posted" };
    }, never);
    await assert.rejects(job(ctx), RunnersPausedError);
    assert.deepEqual([net.seen, log.names().includes("effect.would")], [[], false]);
    // Outside that job the same host is in shadow mode by now.
    await post();
    assert.deepEqual([net.seen, log.names().includes("effect.would")], [[], true]);
  });
});

describe("the file changes while an agent works", () => {
  /** A review whose agent works for two looks after the file changed from `first` to `then`. */
  async function during(first: Mode, then: Mode) {
    const s = reviewing(first);
    const agent = { ended: false };
    s.w.agents.script(async (runner, request) => {
      s.set(then);
      for (let look = 0; look < 2 && request.signal?.aborted !== true; look += 1) {
        s.w.clock.advance(RUN_LOOK_MS);
        for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      }
      agent.ended = request.signal?.aborted === true;
      return PASS(runner, request);
    }, PASS);
    const error = await s.run().then(
      () => null,
      (reason: unknown) => reason,
    );
    return { ...s, agent, error };
  }

  for (const [first, then] of [
    ["live", "shadow"],
    ["live", "off"],
    ["shadow", "off"],
    ["shadow", "gone"],
  ] as const) {
    it(`from ${first} to ${then}: the agent is ended, and the job goes back to the queue`, async () => {
      const s = await during(first, then);
      assert.equal(s.agent.ended, true);
      assert.ok(s.error instanceof RunnersPausedError, String(s.error));
      assert.deepEqual([s.w.host.writes(), s.would(), s.w.verdicts.rows], [[], 0, []]);
      assert.equal(s.w.budget.settled.length, 1, "what it used is counted");
      assert.equal(s.w.checkouts.released, 1);
    });
  }

  it("goes on when the file allows as much as before, or cannot be used", async () => {
    for (const [first, then] of [
      ["shadow", "live"],
      ["live", "live"],
    ] as const) {
      const s = await during(first, then);
      assert.deepEqual([s.agent.ended, s.error], [false, null], `${first} to ${then}`);
    }
    const s = reviewing("live");
    let ended = true;
    s.w.agents.script(async (runner, request) => {
      s.file.text = "repos: [";
      s.w.clock.advance(RUN_LOOK_MS);
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      ended = request.signal?.aborted === true;
      return PASS(runner, request);
    });
    await s.run();
    assert.equal(ended, false);
  });
});

describe("from shadow back to live in one running worker", () => {
  it("a job of shadow mode stays one; its commit is never taken for a pushed one", async () => {
    const s = reviewing("live");
    const commit = "c".repeat(40);
    s.w.unpushedCheckouts.commits.set(commit, {
      files: [{ path: "src/fixed.ts", status: "modified" }],
      diff: "diff --git a/src/fixed.ts b/src/fixed.ts\n",
    });
    const remote = s.w.head();
    const { payload } = unpushedReviewJob(THREAD, remote, commit);
    s.set("shadow");
    s.w.agents.script((runner, request) => {
      s.set("live");
      return PASS(runner, request);
    }, PASS);
    assert.equal((await s.run(payload)).reason, "shadow-to-gate");
    assert.deepEqual(s.w.host.writes(), []);
    assert.deepEqual(
      s.w.verdicts.rows.map((row) => [row.headSha, row.detail["shadow"]]),
      [[commit, true]],
    );

    // The next job is live: it leaves the commit behind and plans the real head.
    const left = await s.run(payload);
    assert.equal(left.reason, "unpushed-left");
    assert.deepEqual(splitOutcome(left)?.followUps[0]?.payload, { headSha: remote });
    assert.equal(s.w.agents.calls.length, 1, "nobody was asked about it again");

    // And the pull request itself is reviewed and posted, as if there had been no shadow run.
    assert.equal((await s.run()).reason, "review-pass");
    assert.equal(s.w.agents.calls.at(-1)?.request.headSha, remote);
    assert.equal(s.w.posted().length, 1);
    assert.ok(!s.w.posted()[0]?.includes(commit));
  });

  it("a worker that started in shadow mode never becomes live", async () => {
    const m = modesFrom("shadow");
    m.set("live");
    await m.modes.current.reread();
    assert.equal(m.modes.of(REPO), "shadow");
  });
});

/** Hail queued a pull request a minute ago, in a worker that started live. */
async function queued() {
  const m = modesFrom("live");
  const off = { internal: "off", external: "off" } as const;
  const h = createStageHarness(
    { stages: off },
    () => ({ mayAct: m.mayAct }),
    (stage) => {
      const pinned = (handler: Handler): Handler => m.modes.pinned(handler, isLastLook);
      return {
        "run.merge": () => pinned(gateHandler(stage(), mergeHandler(stage()))),
        "run.notice": () => pinned(noticeHandler(stage())),
        "run.internal-review": () => pinned(createReviewHandler(stage())),
      };
    },
  );
  const isLastLook = lastLookOf(h.effects);
  follow(h, m.modes);
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  const pr = h.addOptedInPr();
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  await h.run(h.jobFor("pr.labeled", pr.ref));
  const key = h.threadKey(pr.ref);
  const job = (kind: JobKind, payload: JsonObject = {}): NewJob =>
    h.jobFor(kind, pr.ref, { headSha: pr.headSha, ...payload }, "again");
  const run = async (kind: JobKind, payload: JsonObject = {}) => {
    await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
    return h.run(job(kind, payload));
  };
  const look = () => run("run.merge", { execute: true });
  assert.equal((await look()).job.outcome?.reason, "merge-enqueued");
  h.clock.advance(60_000);
  const inQueue = async () => (await h.host.need("mergeQueue").entry(pr.ref)) !== null;
  const row = () => h.effects.get(key, MERGE_EFFECT, pr.headSha);
  const before = h.host.writes().length;
  const sent = () =>
    h.host
      .writes()
      .slice(before)
      .map(({ op }) => op);
  /** What the worker decides before a job. */
  const decide = decideForJob(m.input, m.modes, isLastLook, () => Promise.resolve(elsewhere.now));
  /** Whether another worker still serves the repository. */
  const elsewhere = { now: false };
  const taken = async (kind: JobKind, payload: JsonObject = {}): Promise<boolean> => {
    const { payload: full, threadKey } = job(kind, payload);
    return (await decide(REPO, { kind, payload: full ?? {}, threadKey } as Job)).allowed;
  };
  return { ...m, h, pr, key, run, look, inQueue, row, sent, taken, elsewhere };
}

describe("Hail's own entry in the merge queue when the file stops the repository", () => {
  for (const to of ["shadow", "off", "gone"] as const) {
    it(`${to}: is taken out at the next look, and that is the only write`, async () => {
      const s = await queued();
      s.set(to);
      assert.equal(await s.taken("run.merge"), true);
      assert.equal((await s.look()).job.outcome?.reason, "shadow");
      assert.deepEqual([await s.inQueue(), s.sent()], [false, ["mergeQueue.dequeue"]]);
      assert.equal(await s.row(), null);
    });

    it(`${to}: is taken out by the next job when the file changes in the middle of another stop`, async () => {
      let handedBack = 0;
      for (let after = 1; after < 60; after += 1) {
        const s = await queued();
        s.h.world.killSwitch = true;
        const from = s.file.reads;
        let changed = false;
        s.file.onRead = () => {
          if (changed || s.file.reads - from !== after) return;
          changed = true;
          s.set(to);
        };
        const { result, job } = await s.look();
        if (!changed) break;
        assert.notEqual(job.outcome?.reason, "not-owned", "nobody would look at the entry again");
        if (result === "requeued") {
          handedBack += 1;
          assert.equal(await s.inQueue(), true);
          s.h.clock.advance(60_000);
          await s.look();
        }
        const ended = [await s.inQueue(), s.sent()];
        assert.deepEqual(ended, [false, ["mergeQueue.dequeue"]], String(after));
      }
      assert.ok(handedBack > 0, "no moment handed the job back");
    });
  }

  for (const to of ["off", "gone"] as const) {
    it(`${to}: no other job runs, and none at all once the entry is gone`, async () => {
      const s = await queued();
      s.set(to);
      for (const kind of ["run.internal-review", "run.fixer", "pr.labeled"] as const) {
        assert.equal(await s.taken(kind), false, kind);
      }
      assert.equal(await s.taken("run.merge", { headSha: "d".repeat(40) }), false, "other commit");
      assert.equal(await s.taken("run.notice", { reason: "checks-failed" }), false);
      const review = await s.run("run.internal-review");
      assert.equal(review.result, "requeued", "it waits: the repository may come back");
      assert.deepEqual(s.sent(), []);

      await s.look();
      assert.equal(await s.taken("run.merge"), false, "dropped");
      assert.equal((await s.look()).result, "requeued");
      assert.deepEqual(s.sent(), ["mergeQueue.dequeue"]);
    });

    it(`${to}: an entry that does not leave gets one notice, and Hail goes on trying`, async () => {
      const s = await queued();
      s.h.host.fail("mergeQueue.dequeue", "transient", { times: 100 });
      s.set(to);
      const comments = () => s.sent().filter((op) => op === "comments.post").length;
      let told = 0;
      for (let minute = 0; minute < 8; minute += 1) {
        const { queued: next } = await s.look();
        const notice = next.find(({ kind }) => kind === "run.notice");
        if (notice !== undefined) {
          told += 1;
          assert.equal(await s.taken("run.notice", notice.payload), true);
          await s.run("run.notice", notice.payload);
        }
        s.h.clock.advance(60_000);
      }
      assert.ok(told > 1, "the job asks each time, and only the first is posted");
      assert.equal(comments(), 1);
      const posted = s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).at(-1)?.body ?? "";
      assert.match(posted, /switched off or taken out of Hail's configuration/u);
      assert.match(posted, /merge queue/u);
      assert.deepEqual(new Set(s.sent()), new Set(["mergeQueue.dequeue", "comments.post"]));

      s.h.host.clearFailures();
      await s.look();
      assert.equal(await s.inQueue(), false);
    });
  }

  it("a pull request that is no longer opted in gets no notice, also then", async () => {
    const s = await queued();
    s.h.host.fail("mergeQueue.dequeue", "transient", { times: 100 });
    s.h.host.editPr(s.pr.ref, { labels: [] });
    const from = s.sent().length;
    s.set("off");
    for (let minute = 0; minute < 5; minute += 1) {
      const { queued: next } = await s.look();
      const notice = next.find(({ kind }) => kind === "run.notice");
      if (notice !== undefined) await s.run("run.notice", notice.payload);
      s.h.clock.advance(60_000);
    }
    assert.ok(!s.sent().slice(from).includes("comments.post"));
  });

  it("leaves the entry alone while another worker of the instance still serves the repository", async () => {
    const s = await queued();
    s.set("off");
    s.elsewhere.now = true;
    assert.equal(await s.taken("run.merge"), false);
    s.elsewhere.now = false;
    assert.equal(await s.taken("run.merge"), true);
  });

  it("an instance that lost the lease leaves the entry to the one that has it", async () => {
    const s = await queued();
    s.set("off");
    s.input.ownership.owner = () =>
      Promise.resolve({
        ...{ repoId: "repo:11", instanceId: "hail-b", epoch: 2 },
        share: null,
        ...{ claimedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) },
      });
    assert.equal(await s.taken("run.merge"), false);
    assert.equal((await s.look()).result, "requeued");
    assert.deepEqual(s.sent(), []);
  });
});
