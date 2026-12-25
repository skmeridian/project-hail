// One comment, two ingest paths. The webhook and the poll report the same
// comment under different delivery ids; the processed-event record they share
// is what keeps it from being enqueued twice once the first job has finished.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { IngestAdmission, IngestResult } from "../../../src/core/types.js";
import type { NewDelivery, NewJob } from "../../../src/core/types.js";
import { signGitHubBody } from "../../../src/forge/github/signature.js";
import { createGitHubWebhookSource } from "../../../src/forge/github/webhook.js";
import { pollRepo } from "../../../src/pipeline/poll/index.js";
import type { PollDeps, PollSource } from "../../../src/pipeline/poll/index.js";
import { createWebhookHandler } from "../../../src/webhook/handler.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { inMemoryTransaction } from "../../fakes/memoryTx.js";
import { MemoryPollCursorStore } from "../../fakes/pollCursorStore.js";
import { MemoryProcessedEventStore } from "../../fakes/processedEventStore.js";
import { DEFAULT_FORGE, at, comment, pull, widgets } from "./support.js";

const SECRET = "invented-webhook-secret";

/**
 * A queue whose jobs finish at once: nothing stays queued, so the dedupe key
 * merges nothing and every accepted delivery is a new job. This is the
 * situation in which a second delivery of the same comment used to run again.
 */
class FinishingQueue {
  readonly deliveries = new Set<string>();
  readonly jobs: NewJob[] = [];

  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult> {
    return inMemoryTransaction(async (tx) => {
      if (admit !== undefined && !(await admit(tx))) {
        return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
      }
      const deliveryId = delivery.deliveryId;
      if (this.deliveries.has(deliveryId)) return { duplicate: true, deliveryId, jobs: [] };
      this.deliveries.add(deliveryId);
      this.jobs.push(...jobs);
      const results = jobs.map((_, n) => ({ jobId: `${deliveryId}-${String(n)}`, created: true }));
      return { duplicate: false, deliveryId, jobs: results };
    });
  }

  comments(): NewJob[] {
    return this.jobs.filter((job) => job.kind === "comment");
  }
}

function rig() {
  const queue = new FinishingQueue();
  const processedEvents = new MemoryProcessedEventStore();
  const clock = new FakeClock(new Date(at(30)));
  const github = createGitHubWebhookSource({
    forgeId: DEFAULT_FORGE,
    defaultForgeId: DEFAULT_FORGE,
    secrets: [SECRET],
  });
  const handle = createWebhookHandler({
    serves: () => true,
    sourceFor: (forgeId) => (forgeId === DEFAULT_FORGE ? github : undefined),
    store: queue,
    processedEvents,
    log: new MemoryLogger(),
    clock,
    maxBodyBytes: 65_536,
  });
  const forge = { prs: [pull(7)], comments: [] as ReturnType<typeof comment>[] };
  const source: PollSource = {
    listPrs: () => Promise.resolve(forge.prs),
    getPr: () => Promise.reject(new Error("every pull request is listed")),
    listComments: () => Promise.resolve(forge.comments),
    listReviews: () => Promise.resolve([]),
    listThreads: () => Promise.resolve([]),
  };
  const deps: PollDeps = {
    repos: () => [widgets],
    sourceFor: () => source,
    cursors: new MemoryPollCursorStore(),
    jobs: queue,
    processedEvents,
    optIns: { get: () => Promise.resolve(null) },
    defaultForgeId: DEFAULT_FORGE,
  };
  let delivery = 0;
  /** Delivers the comment by webhook, as the forge would report it. */
  const webhook = (action: "created" | "edited", updatedAt: string) => {
    delivery += 1;
    const raw = new TextEncoder().encode(
      JSON.stringify({
        action,
        issue: { number: 7, pull_request: { url: "https://api.forge.example/pulls/7" } },
        comment: {
          id: 9001,
          user: { login: "bob", id: 102 },
          body: "bot:review",
          created_at: at(31),
          updated_at: updatedAt,
        },
        repository: { full_name: widgets.slug },
        sender: { login: "bob", id: 102 },
      }),
    );
    return handle({
      method: "POST",
      path: `/webhook/${DEFAULT_FORGE}`,
      headers: {
        "x-github-event": "issue_comment",
        "x-github-delivery": `0b1c2d3e-0000-4000-8000-00000000000${String(delivery)}`,
        "x-hub-signature-256": signGitHubBody(raw, SECRET),
      },
      rawBody: raw,
    });
  };
  /** Lets the poll see the comment as the comments API would list it. */
  const listed = (updatedAt?: string) => {
    const edited = updatedAt === undefined ? {} : { updatedAt };
    forge.prs = [pull(7, { updatedAt: updatedAt ?? at(31) })];
    forge.comments = [comment("9001", at(31), { author: { login: "bob", id: "102" }, ...edited })];
  };
  const poll = (minute: number) => pollRepo(deps, widgets, new Date(at(minute)));
  return { queue, webhook, listed, poll };
}

describe("a comment delivered by webhook and by polling", () => {
  it("is enqueued once when the webhook comes first", async () => {
    const { queue, webhook, listed, poll } = rig();
    await poll(30);
    assert.equal((await webhook("created", at(31))).status, 202);
    assert.equal(queue.comments().length, 1);

    listed();
    const result = await poll(32);
    assert.equal(result.events, 1);
    assert.equal(result.duplicates, 1);
    assert.equal(result.enqueued, 0);
    assert.equal(queue.comments().length, 1, "the polled copy must not run the command again");
    // Both paths built the same job key for it; only the delivery ids differ.
    assert.equal(queue.comments()[0]?.dedupeKey, "octo-org/widgets#7:comment:9001");
  });

  it("is enqueued once when the poll comes first", async () => {
    const { queue, webhook, listed, poll } = rig();
    await poll(30);
    listed();
    assert.equal((await poll(32)).enqueued, 1);
    const late = await webhook("created", at(31));
    assert.equal(late.status, 200);
    assert.deepEqual(JSON.parse(late.body), { status: "duplicate" });
    assert.equal(queue.comments().length, 1);
  });

  it("is taken in again when it is edited, once per edit", async () => {
    const { queue, webhook, listed, poll } = rig();
    await poll(30);
    await webhook("created", at(31));
    assert.equal((await webhook("edited", at(45))).status, 202);
    assert.equal(queue.comments().length, 2);
    listed(at(45));
    assert.equal((await poll(46)).enqueued, 0);
    assert.equal(queue.comments().length, 2);
  });
});
