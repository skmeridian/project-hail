import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TickContext } from "../../../src/core/types.js";
import { HostError, RateLimited, deliveryOf, jobOf } from "../../../src/forge/types.js";
import type { Comment, NormalisedEvent, PrFilter, PullRequest } from "../../../src/forge/types.js";
import type { RepoRef } from "../../../src/forge/types.js";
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
  filters: PrFilter[] = [];
  activityReads = 0;

  listPrs(repo: RepoRef, filter: PrFilter): Promise<PullRequest[]> {
    this.filters.push(filter);
    const failure = this.fail.get(repo.slug);
    if (failure !== undefined) return Promise.reject(failure);
    return Promise.resolve(this.prs.get(repo.slug) ?? []);
  }

  listComments(target: { number: number }): Promise<Comment[]> {
    this.activityReads += 1;
    if (this.failActivity !== null) return Promise.reject(this.failActivity);
    return Promise.resolve(this.comments.get(target.number) ?? []);
  }

  listReviews(): Promise<[]> {
    return Promise.resolve([]);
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
    // The newest update (minute 0) is older than the start of the first pass less the clock margin.
    assert.deepEqual(source.filters[1], { state: "all", updatedSince: "2026-03-01T10:00:00.000Z" });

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
