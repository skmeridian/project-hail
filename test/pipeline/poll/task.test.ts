import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TickContext } from "../../../src/core/types.js";
import { HostError, RateLimited, deliveryOf, jobOf } from "../../../src/forge/types.js";
import type { Comment, NormalisedEvent, PrFilter, PullRequest } from "../../../src/forge/types.js";
import type { Actor, PrRef, RepoRef, ReviewThread } from "../../../src/forge/types.js";
import { POLL_TASK_ID, createPollTask, pollRepo } from "../../../src/pipeline/poll/index.js";
import type { PollDeps, PollOptions, PollSource } from "../../../src/pipeline/poll/index.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryPollCursorStore } from "../../fakes/pollCursorStore.js";
import { MemoryProcessedEventStore } from "../../fakes/processedEventStore.js";
import { DEFAULT_FORGE, IngestRecorder, SHA_B, at, comment, pull, widgets } from "./support.js";

const gadgets: RepoRef = { forgeId: DEFAULT_FORGE, slug: "octo-org/gadgets" };
const remote: RepoRef = { forgeId: "gl", slug: "octo-group/tools" };

/** A scripted forge. `prs` and `comments` are what the next read returns; `fail` throws per slug. */
class ScriptedSource implements PollSource {
  prs = new Map<string, PullRequest[]>();
  comments = new Map<number, Comment[]>();
  fail = new Map<string, Error>();
  failActivity: Error | null = null;
  /** What reading one pull request on its own returns, by number. */
  single = new Map<number, PullRequest>();
  gets: number[] = [];
  filters: PrFilter[] = [];
  activityReads = 0;
  threads: ReviewThread[] = [];
  labelReads: string[] = [];
  failLabels: Error | null = null;

  listPrs(repo: RepoRef, filter: PrFilter): Promise<PullRequest[]> {
    this.filters.push(filter);
    const failure = this.fail.get(repo.slug);
    if (failure !== undefined) return Promise.reject(failure);
    return Promise.resolve(this.prs.get(repo.slug) ?? []);
  }

  getPr(ref: PrRef): Promise<PullRequest> {
    this.gets.push(ref.number);
    const pr = this.single.get(ref.number);
    return pr === undefined
      ? Promise.reject(new HostError("not_found", "no such pull request", 404))
      : Promise.resolve(pr);
  }

  listComments(target: { number: number }, options: { since?: string } = {}): Promise<Comment[]> {
    this.activityReads += 1;
    if (this.failActivity !== null) return Promise.reject(this.failActivity);
    const from = Date.parse(options.since ?? at(0));
    const all = this.comments.get(target.number) ?? [];
    return Promise.resolve(all.filter((c) => !(Date.parse(c.updatedAt ?? c.createdAt) < from)));
  }

  listReviews(): Promise<[]> {
    return Promise.resolve([]);
  }

  listThreads(): Promise<ReviewThread[]> {
    return Promise.resolve(this.threads);
  }

  labelAppliedBy(pr: PrRef, label: string): Promise<Actor | null> {
    this.labelReads.push(`${String(pr.number)} ${label}`);
    return this.failLabels === null
      ? Promise.resolve({ login: "hail-bot", id: "4100" })
      : Promise.reject(this.failLabels);
  }
}

function setup(repos: RepoRef[] = [widgets], options?: PollOptions) {
  const source = new ScriptedSource();
  const jobs = new IngestRecorder();
  const cursors = new MemoryPollCursorStore();
  const log = new MemoryLogger();
  const clock = new FakeClock(new Date(at(30)));
  const processedEvents = new MemoryProcessedEventStore();
  const base = { repos: () => repos, sourceFor: () => source, cursors, jobs, processedEvents };
  const deps: PollDeps = {
    ...base,
    defaultForgeId: DEFAULT_FORGE,
    optIns: { get: () => Promise.resolve({ at: at(0), stated: true, since: at(0) }) },
    ...(options ? { options } : {}),
  };
  const abort = new AbortController();
  const ctx: TickContext = { log, clock, signal: abort.signal };
  const tick = () => createPollTask(deps).run(ctx);
  return { source, jobs, cursors, log, clock, deps, abort, tick };
}

describe("polling tick task", () => {
  it("is a short task with a stable id", () => {
    const task = createPollTask(setup().deps);
    assert.equal(task.id, POLL_TASK_ID);
    assert.equal(task.id, "ingest.poll");
    assert.deepEqual(task.needs, []);
  });

  it("ingests what changed between ticks and nothing on a quiet tick", async () => {
    const { source, jobs, tick } = setup();
    source.prs.set(widgets.slug, [pull(7)]);
    assert.deepEqual((await tick()).counts, {
      repos: 1,
      failed: 0,
      events: 1,
      enqueued: 1,
      duplicates: 0,
      deferred: 0,
    });
    assert.deepEqual(source.filters[0], { state: "open" });
    assert.equal((await tick()).counts?.["events"], 0);
    // Every poll lists every open pull request: no time bound that could hide one.
    assert.deepEqual(source.filters[1], { state: "open" });

    source.prs.set(widgets.slug, [pull(7, { headSha: SHA_B, updatedAt: at(31) })]);
    source.comments.set(7, [comment("c1", at(31))]);
    assert.equal((await tick()).counts?.["enqueued"], 2);
    assert.deepEqual(
      [...jobs.queued.keys()],
      [
        "octo-org/widgets#7:pr.opened",
        "octo-org/widgets#7:pr.synchronize",
        "octo-org/widgets#7:comment:c1",
      ],
    );
    assert.equal(jobs.queued.get("octo-org/widgets#7:comment:c1")?.threadKey, "octo-org/widgets#7");
  });

  it("finds a changed pull request wherever it stands in the listing", async () => {
    const { source, jobs, tick } = setup();
    source.prs.set(widgets.slug, [pull(7), pull(8), pull(9)]);
    await tick();
    source.prs.set(widgets.slug, [
      pull(7, { headSha: SHA_B, updatedAt: at(31) }),
      pull(8),
      // Out of order: newer than the ones before it, yet listed last.
      pull(9, { headSha: SHA_B, updatedAt: at(32) }),
      // The listing repeats a row that moved while it was paged.
      pull(7, { headSha: SHA_B, updatedAt: at(31) }),
    ]);
    assert.equal((await tick()).counts?.["enqueued"], 2);
    assert.equal(jobs.queued.has("octo-org/widgets#9:pr.synchronize"), true);
    assert.equal(source.activityReads, 2);
  });

  it("reads a known open pull request on its own when the listing lacks it", async () => {
    const { source, jobs, tick } = setup();
    source.prs.set(widgets.slug, [pull(7), pull(8), pull(9)]);
    await tick();
    source.prs.set(widgets.slug, [pull(9)]);
    source.single.set(7, pull(7, { state: "merged", updatedAt: at(31) }));
    // Still open and changed: paging skipped it.
    source.single.set(8, pull(8, { headSha: SHA_B, updatedAt: at(31) }));
    assert.equal((await tick()).counts?.["enqueued"], 2);
    assert.deepEqual(source.gets, [7, 8]);
    assert.equal(jobs.queued.get("octo-org/widgets#7:pr.closed")?.payload["merged"], true);
    assert.equal(jobs.queued.has("octo-org/widgets#8:pr.synchronize"), true);
    await tick();
    assert.deepEqual(source.gets, [7, 8, 8], "a closed one is not read again");
  });

  it("reads the activity of an opted-in pull request again after an hour, changed ones first", async () => {
    const { source, jobs, clock, deps } = setup([widgets], { maxActivityReads: 1 });
    const optedIn = {
      get: (key: string) =>
        Promise.resolve(key.endsWith("#7") ? { at: at(0), stated: true, since: at(0) } : null),
    };
    const tick = () => pollRepo({ ...deps, optIns: optedIn }, widgets, clock.now());
    source.prs.set(widgets.slug, [pull(7), pull(8)]);
    await tick();
    // The forge never moves the update time for this comment.
    source.comments.set(7, [comment("c1", at(31))]);
    clock.advance(59 * 60_000);
    await tick();
    assert.equal(source.activityReads, 0);
    clock.advance(60_000);
    source.prs.set(widgets.slug, [pull(7), pull(8, { headSha: SHA_B, updatedAt: at(32) })]);
    assert.equal((await tick()).deferred, 0);
    assert.equal(jobs.queued.has("octo-org/widgets#8:pr.synchronize"), true);
    assert.equal(jobs.queued.has("octo-org/widgets#7:comment:c1"), false, "one read per poll");
    await tick();
    assert.equal(jobs.queued.has("octo-org/widgets#7:comment:c1"), true);
    assert.equal(source.activityReads, 2);
    await tick();
    assert.equal(source.activityReads, 2, "read again only after another hour");
  });

  it("finds a comment that appears long after its time, on a quiet and on a busy pull request", async () => {
    for (const busy of [false, true]) {
      const { source, jobs, clock, tick } = setup();
      const list = (minute: number) => {
        source.prs.set(widgets.slug, [pull(7, { updatedAt: at(minute) })]);
      };
      list(0);
      // Written before polling began: never reported.
      const old = comment("c0", at(2));
      source.comments.set(7, [old]);
      await tick();
      clock.advance(25 * 60_000);
      list(55);
      source.comments.set(7, [old, comment("c2", at(55))]);
      assert.equal((await tick()).counts?.["events"], 1);

      // Timed 24 minutes before the newest comment, so the mark is well past it.
      source.comments.set(7, [old, comment("c1", at(31)), comment("c2", at(55))]);
      if (busy) {
        list(56);
        assert.equal((await tick()).counts?.["events"], 0, "only a complete read can show it");
        list(57);
      }
      clock.advance(35 * 60_000);
      const result = await tick();
      assert.equal(
        result.counts?.["events"],
        1,
        "found within the hour, and nothing else repeated",
      );
      assert.equal(jobs.queued.has("octo-org/widgets#7:comment:c1"), true);
      assert.equal(jobs.queued.has("octo-org/widgets#7:comment:c0"), false);
      clock.advance(60 * 60_000);
      assert.equal((await tick()).counts?.["events"], 0);
    }
  });

  it("starts over when another repository has the name, and keeps the cursor of the same one", async () => {
    const { source, cursors, deps } = setup();
    let id = "101";
    const poll = (minute: number) =>
      pollRepo(
        {
          ...deps,
          sourceFor: () => Object.assign(source, { stableId: () => Promise.resolve(id) }),
        },
        widgets,
        new Date(at(minute)),
      );
    source.prs.set(widgets.slug, [pull(7), pull(8)]);
    assert.equal((await poll(30)).events, 2);
    assert.equal((await poll(31)).events, 0, "the same repository");
    assert.equal((await cursors.load(widgets.slug))?.cursor.repoId, "101");

    id = "202";
    source.prs.set(widgets.slug, [pull(7, { updatedAt: at(32) })]);
    source.gets = [];
    assert.equal((await poll(33)).events, 1, "its pull request 7 is a new one");
    assert.deepEqual(source.gets, [], "pull request 8 is not looked for in the new repository");
    const { cursor } = (await cursors.load(widgets.slug)) ?? {};
    assert.deepEqual([cursor?.repoId, Object.keys(cursor?.prs ?? {})], ["202", ["7"]]);
  });

  it("reads a held repository once, and finds what happened meanwhile after the confirmation", async () => {
    const { source, jobs, log, clock, deps } = setup();
    let id = "101";
    let heldFor: string | null = null;
    const task = createPollTask({
      ...deps,
      sourceFor: () => Object.assign(source, { stableId: () => Promise.resolve(id) }),
      heldId: () => Promise.resolve(heldFor),
    });
    const tick = async (minute: number) => {
      clock.advance(Date.parse(at(minute)) - clock.now().getTime());
      return (await task.run({ log, clock, signal: new AbortController().signal })).counts;
    };
    source.prs.set(widgets.slug, [pull(1)]);
    await tick(30);

    id = "202";
    heldFor = "202";
    source.prs.set(widgets.slug, [pull(7, { updatedAt: at(31) })]);
    assert.equal(
      (await tick(32))?.["enqueued"],
      1,
      "the first pass gives the new repository a cursor",
    );
    source.prs.set(widgets.slug, [
      pull(7, { updatedAt: at(33), headSha: SHA_B, labels: ["bot"] }),
      pull(8, { updatedAt: at(34) }),
    ]);
    source.comments.set(7, [comment("1", at(33))]);
    const before = [...jobs.queued.keys()];
    for (const minute of [35, 45, 58]) assert.equal((await tick(minute))?.["repos"], 0);
    assert.deepEqual([...jobs.queued.keys()], before, "nothing piles up while it is held");
    assert.equal(log.names().filter((name) => name === "poll.repo.held").length, 3);

    heldFor = null;
    await tick(59);
    const found = [...jobs.queued].filter(([key]) => !before.includes(key));
    const kinds = found.map(([, job]) => `${job.threadKey} ${job.kind}`);
    assert.deepEqual(kinds.sort(), [
      "octo-org/widgets#7 comment",
      "octo-org/widgets#7 pr.labeled",
      "octo-org/widgets#7 pr.synchronize",
      "octo-org/widgets#8 pr.opened",
    ]);
  });

  it("does not ask a rate-limited forge for the id, and keeps the cursor it had", async () => {
    const { source, cursors, clock, tick } = setup();
    let asked = 0;
    let failure: Error | null = null;
    Object.assign(source, {
      stableId: () => {
        asked += 1;
        return failure === null ? Promise.resolve("101") : Promise.reject(failure);
      },
    });
    source.prs.set(widgets.slug, [pull(7)]);
    await tick();
    failure = new RateLimited("slow down", "primary", new Date(at(50)));
    await tick();
    assert.equal(asked, 2);
    const { cursor } = (await cursors.load(widgets.slug)) ?? {};
    assert.deepEqual([cursor?.repoId, Object.keys(cursor?.prs ?? {})], ["101", ["7"]]);
    clock.advance(60_000);
    await tick();
    assert.equal(asked, 2, "left alone until the limit ends");
  });

  it("collapses with a webhook that reported the same change", async () => {
    const { source, jobs, tick } = setup();
    source.prs.set(widgets.slug, [pull(7)]);
    await tick();
    // The webhook for the push arrives first, with the forge's own delivery id.
    const webhook: NormalisedEvent = {
      deliveryId: "0f8c1d1e-0000-4000-8000-000000000001",
      event: "pull_request",
      action: "synchronize",
      kind: "pr.synchronize",
      repo: widgets,
      threadKey: "octo-org/widgets#7",
      concurrencyKey: "octo-org/widgets#7",
      dedupeKey: "octo-org/widgets#7:pr.synchronize",
      payload: { pr: 7, headSha: SHA_B },
    };
    await jobs.ingest(deliveryOf(webhook), [jobOf(webhook)]);
    const queuedBefore = jobs.queued.size;
    source.prs.set(widgets.slug, [pull(7, { headSha: SHA_B, updatedAt: at(31) })]);
    await tick();
    assert.equal(jobs.queued.size, queuedBefore);
  });

  it("replays as duplicates when the cursor write did not happen", async () => {
    const { source, jobs, cursors, deps } = setup();
    source.prs.set(widgets.slug, [pull(7), pull(8)]);
    jobs.failNext = true;
    await assert.rejects(pollRepo(deps, widgets, new Date(at(30))));
    assert.equal(cursors.saves, 0);
    const retry = await pollRepo(deps, widgets, new Date(at(30)));
    assert.equal(retry.events, 2);
    assert.equal(retry.enqueued, 2);
    assert.equal(jobs.queued.size, 2);
  });

  it("lets one of two concurrent polls win the cursor and records events once", async () => {
    const { source, jobs, cursors, deps, log, tick } = setup();
    source.prs.set(widgets.slug, [pull(7)]);
    const [a, b] = await Promise.all([
      pollRepo(deps, widgets, new Date(at(30))),
      pollRepo(deps, widgets, new Date(at(30))),
    ]);
    assert.deepEqual([a.cursorSaved, b.cursorSaved].sort(), [false, true]);
    assert.equal(a.enqueued + b.enqueued, 1);
    assert.equal(a.duplicates + b.duplicates, 1);
    assert.equal(jobs.deliveries.size, 1);
    assert.equal(cursors.saves, 1);

    // The task reports a lost cursor race instead of failing.
    const stale = await cursors.load("octo-org/widgets");
    cursors.load = () => Promise.resolve(stale === null ? null : { ...stale, revision: 99 });
    await tick();
    assert.equal(log.names().includes("poll.cursor.conflict"), true);
  });

  it("keeps polling other repositories when one fails, and logs only the error kind", async () => {
    const { source, log, tick } = setup([widgets, gadgets]);
    source.fail.set(
      widgets.slug,
      new HostError("truncated", "listing of octo-org/widgets cut off"),
    );
    source.prs.set(gadgets.slug, [pull(2, {}, gadgets)]);
    const result = await tick();
    assert.equal(result.counts?.["failed"], 1);
    assert.equal(result.counts?.["enqueued"], 1);
    const failed = log.events.find((entry) => entry.name === "poll.repo.failed");
    assert.deepEqual(failed?.fields, {
      repo: "octo-org/widgets",
      forge: "main",
      error: "truncated",
    });
  });

  it("treats a rate limit as not now: skips the rest of that forge only", async () => {
    const { source, log, tick } = setup([widgets, gadgets, remote]);
    const resetAt = new Date(at(45));
    source.fail.set(widgets.slug, new RateLimited("slow down", "primary", resetAt));
    source.prs.set(gadgets.slug, [pull(2, {}, gadgets)]);
    source.prs.set(remote.slug, [pull(3, {}, remote)]);
    const result = await tick();
    assert.equal(result.counts?.["failed"], 0);
    assert.equal(result.counts?.["repos"], 1);
    assert.equal(source.filters.length, 2);
    assert.deepEqual(
      log.events.filter((entry) => entry.name === "poll.rate-limited").map((entry) => entry.fields),
      [{ repo: "octo-org/widgets", forge: "main", until: resetAt }],
    );
  });

  it("obeys a rate limit on later ticks until it ends, and at most for an hour", async () => {
    // The limited repository comes second: the first must not be read either.
    const { source, clock, log, tick } = setup([gadgets, widgets, remote]);
    const limit = (resetAt: string) =>
      source.fail.set(widgets.slug, new RateLimited("slow down", "primary", new Date(resetAt)));
    limit(at(45));
    await tick();
    assert.equal(source.filters.length, 3);
    source.fail.clear();
    clock.advance(14 * 60_000);
    assert.equal((await tick()).counts?.["repos"], 1);
    assert.equal(source.filters.length, 4, "only the other forge was read");
    assert.equal(log.events.at(-2)?.name, "poll.rate-limited");
    clock.advance(60_000);
    assert.equal((await tick()).counts?.["repos"], 3);
    assert.equal((await tick()).counts?.["repos"], 3, "the stored time is cleared");
    limit("2031-01-01T00:00:00Z");
    await tick();
    source.fail.clear();
    clock.advance(60 * 60_000);
    assert.equal((await tick()).counts?.["repos"], 3);
  });

  it("obeys a rate limit met while reading activity on the next tick too", async () => {
    const { source, tick } = setup();
    source.prs.set(widgets.slug, [pull(7)]);
    await tick();
    source.prs.set(widgets.slug, [pull(7, { headSha: SHA_B, updatedAt: at(31) })]);
    source.failActivity = new RateLimited("slow down", "secondary", new Date(at(45)));
    await tick();
    await tick();
    assert.equal(source.filters.length, 2);
  });

  it("reads the threads and the account behind a new label, and keeps the event when it cannot", async () => {
    const { source, jobs, tick } = setup();
    source.prs.set(widgets.slug, [pull(7, { labels: ["old"] })]);
    await tick();
    source.prs.set(widgets.slug, [pull(7, { labels: ["old", "new"], updatedAt: at(31) })]);
    source.threads = [
      {
        id: "t1",
        resolved: false,
        path: null,
        line: null,
        author: { login: "eve", id: "55" },
        body: "Why?",
        createdAt: at(31),
        replies: [],
      },
    ];
    await tick();
    assert.deepEqual(source.labelReads, ["7 new"]);
    const by = (kind: string) =>
      [...jobs.queued.values()]
        .filter((job) => job.kind === kind)
        .map((job) => job.payload["authorId"]);
    assert.deepEqual(by("pr.labeled"), ["4100"]);
    assert.deepEqual(by("review"), ["55"]);
    source.failLabels = new HostError("transient", "bad gateway", 502);
    source.prs.set(widgets.slug, [pull(7, { labels: ["old", "new", "third"], updatedAt: at(32) })]);
    await tick();
    assert.deepEqual(by("pr.labeled"), ["4100", undefined]);
  });

  it("defers pull requests whose activity could not be read or is over the read budget", async () => {
    const { source, jobs, tick } = setup([widgets], { maxActivityReads: 1 });
    source.prs.set(widgets.slug, [pull(7), pull(8)]);
    await tick();
    source.prs.set(widgets.slug, [
      pull(7, { headSha: SHA_B, updatedAt: at(31) }),
      pull(8, { headSha: SHA_B, updatedAt: at(31) }),
    ]);
    assert.equal((await tick()).counts?.["deferred"], 1);
    assert.equal(source.activityReads, 1);
    assert.equal(jobs.queued.has("octo-org/widgets#8:pr.synchronize"), false);
    assert.equal((await tick()).counts?.["deferred"], 0);
    assert.equal(jobs.queued.has("octo-org/widgets#8:pr.synchronize"), true);

    source.failActivity = new HostError("transient", "bad gateway", 502);
    source.prs.set(widgets.slug, [pull(7, { headSha: SHA_B, labels: ["bot"], updatedAt: at(32) })]);
    assert.equal((await tick()).counts?.["deferred"], 1);
    assert.equal(jobs.queued.has("octo-org/widgets#7:pr.labeled"), false);
    source.failActivity = null;
    await tick();
    assert.equal(jobs.queued.has("octo-org/widgets#7:pr.labeled"), true);
  });

  it("stops between repositories when the tick is aborted", async () => {
    const { source, abort, tick } = setup([widgets, gadgets]);
    abort.abort();
    assert.equal((await tick()).counts?.["repos"], 0);
    assert.equal(source.filters.length, 0);
  });
});
