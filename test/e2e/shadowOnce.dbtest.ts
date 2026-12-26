import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { exhaustedNotice } from "../../src/cli/compose/exhaustedNotice.js";
import { composeWorker } from "../../src/cli/compose/root.js";
import type { ComposedWorker, ComposeWorkerOptions } from "../../src/cli/compose/root.js";
import { composeLoopGovernor } from "../../src/cli/compose/governor.js";
import { ComposeError, systemClock } from "../../src/cli/compose/runtime.js";
import type { HostRuntime } from "../../src/cli/compose/runtime.js";
import { parseConfig } from "../../src/config/parse.js";
import { connectDb } from "../../src/core/db.js";
import { repoOwnershipId } from "../../src/core/ownership.js";
import { OwnershipLostError, unfenced } from "../../src/core/ownershipFence.js";
import { confirmRepoId } from "../../src/core/repoAgreements.js";
import { PgHoldStore } from "../../src/core/holds.js";
import { PgEffectLedger } from "../../src/core/effects.js";
import { PgJobStore } from "../../src/core/queue.js";
import { RunnersPausedError, TransientError } from "../../src/core/types.js";
import { readMigrations } from "../../src/core/migrate.js";
import { createRepoOwnershipStore } from "../../src/core/ownershipPg.js";
import { createProcessedEventStore } from "../../src/core/processedEventsPg.js";
import type { Job } from "../../src/core/types.js";
import { signGitHubBody } from "../../src/forge/github/signature.js";
import type { HandlerDeps } from "../../src/pipeline/handlers/deps.js";
import { createStateStores } from "../../src/pipeline/stores/index.js";
import { createWebhookHandler } from "../../src/webhook/handler.js";
import { minimal } from "../config/fixtures.js";
import { PgWorkerPresenceStore } from "../../src/core/workerPresence.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { BASE, HEAD, pullJson } from "../forge/github/restFixtures.js";
import { pullRequestBody } from "../forge/github/webhookFixtures.js";
import { memoryFetch, testRuntime } from "../cli/support.js";
import { makeTempRoot } from "../workspace/support/harness.js";

// The first end-to-end path: a migrated database, one event through webhook
// ingest, and `worker --mode once` on the composed graph, with the real
// GitHub adapter talking to an in-memory network. The repository is in shadow
// mode, so the proof is that work happens and nothing is sent.

const THREAD = "octo-org/widgets#7";
const PULL_URL = "https://api.github.com/repos/octo-org/widgets/pulls/7";
const REPO_URL = "https://api.github.com/repos/octo-org/widgets";
const REPO_ID = 11;
const ALICE = { login: "alice", id: 101, type: "User" };
const ENV = {
  HAIL_BOT_CREDENTIAL: "invented-bot-credential-value",
  HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
};

const config = parseConfig(
  minimal({
    secrets: { bot: "env:HAIL_BOT_CREDENTIAL", hook: "env:HAIL_WEBHOOK_SECRET" },
    forges: {
      main: {
        kind: "github",
        auth: { type: "token", token: "${secret:bot}" },
        bot_id: "4000",
        webhook: { secret: "${secret:hook}" },
      },
    },
    routing: { instance_id: "hail-e2e" },
    // Its hourly job would be claimed between the jobs this story counts.
    reconcile: { enabled: false },
    defaults: {
      trust: { maintainers: [{ id: "101", login: "alice" }] },
      roles: { review: { agents: ["helper"] } },
      fix: { enabled: false },
      consent: { mode: "branch", pattern: "feature/*" },
    },
    repos: { "octo-org/widgets": { mode: "shadow" } },
  }),
);

// The composed stores refuse a write outside a running job; the test's own preparations use these.
const fence = unfenced("a test prepares state while no worker runs");
const queueOf = ({ db }: ComposedWorker): PgJobStore =>
  new PgJobStore(db, { fence, onExhausted: exhaustedNotice });
const holdsOf = ({ db }: ComposedWorker): PgHoldStore => new PgHoldStore(db, { fence });

interface LogLine {
  readonly event: string;
  readonly [field: string]: unknown;
}

describe("shadow mode, end to end: ingest, then worker --mode once", () => {
  let scratch: TestDb;
  const network = memoryFetch({
    [`GET ${REPO_URL}`]: { id: REPO_ID, full_name: "octo-org/widgets", default_branch: "main" },
    [`GET ${PULL_URL}`]: pullJson({ user: ALICE }),
    [`GET ${REPO_URL}/pulls/8`]: pullJson({ number: 8, user: ALICE }),
    [`GET ${REPO_URL}/pulls/9`]: pullJson({ number: 9, user: ALICE }),
    [`GET ${REPO_URL}/pulls/10`]: pullJson({ number: 10, user: ALICE }),
    [`GET ${REPO_URL}/pulls/12`]: pullJson({ number: 12, user: ALICE }),
    [`GET ${REPO_URL}/pulls/13`]: pullJson({ number: 13, user: ALICE }),
    [`GET ${REPO_URL}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { sha: BASE } },
  });
  const lines: string[] = [];
  const warnings: string[] = [];

  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  const events = (): LogLine[] => lines.map((line) => JSON.parse(line) as LogLine);
  const compose = (
    schema = scratch.schema,
    changes: Partial<ComposeWorkerOptions & Pick<HostRuntime, "onStop" | "fetch">> = {},
    settings = config,
  ): Promise<ComposedWorker> => {
    const { onStop, fetch = network.fetch, ...options } = changes;
    const { runtime } = testRuntime({
      env: { ...ENV, HAIL_DATABASE_URL: testDatabaseUrl() },
      fetch,
      clock: systemClock,
      connectDb,
      readMigrations: () => readMigrations(),
      logLine: (line) => lines.push(line),
      ...(onStop === undefined ? {} : { onStop }),
    });
    return composeWorker(settings, runtime, {
      mode: "once",
      capabilities: new Set(),
      schema,
      warn: (text) => warnings.push(text),
      // The build composes no governor of its own yet; this one bounds nothing, over one event.
      loopGovernor: () => Promise.resolve({ action: "continue" }),
      ...options,
    });
  };
  /** One `worker --mode once`: composes a fresh process-worth of graph, runs it, and lets it close everything. */
  const once = async (
    capabilities: ComposeWorkerOptions["capabilities"] = new Set(),
    settings = config,
  ): Promise<{ claimed: number; failed: number }> => {
    const worker = await compose(scratch.schema, { capabilities }, settings);
    const { claimed, failed } = await worker.run();
    return { claimed, failed };
  };
  const jobs = async (): Promise<Job[]> => {
    const worker = await compose();
    try {
      return await worker.jobs.list({});
    } finally {
      await worker.close();
    }
  };
  const only = (all: readonly Job[], kind: string): Job => {
    const found = all.filter((job) => job.kind === kind);
    assert.equal(found.length, 1, `expected exactly one ${kind} job`);
    return found[0] as Job;
  };

  it("refuses to start on a database nobody migrated, naming hail migrate", async () => {
    const empty = await openTestDb({ migrate: false });
    try {
      await assert.rejects(compose(empty.schema), (error: unknown) => {
        assert.ok(error instanceof ComposeError);
        assert.match(error.message, /schema is not current: .*run `hail migrate` first/u);
        return true;
      });
    } finally {
      await empty.close();
    }
  });

  it("takes a signed webhook delivery in and queues one job", async () => {
    const worker = await compose();
    try {
      const handle = createWebhookHandler({
        serves: () => true,
        sourceFor: (forgeId) =>
          worker.forges.ids().includes(forgeId) ? worker.forges.get(forgeId).webhooks : undefined,
        store: worker.jobs,
        processedEvents: createProcessedEventStore({
          // The store declares a wider parameter type than the driver's; its values are all text.
          query: (text, values) => worker.db.query(text, values as string[] | undefined),
        }),
        log: worker.log,
        clock: systemClock,
        maxBodyBytes: 1_000_000,
      });
      const rawBody = new TextEncoder().encode(
        JSON.stringify(pullRequestBody("labeled", { label: { name: "bot" } })),
      );
      const response = await handle({
        method: "POST",
        path: "/webhook/main",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "00000000-0000-4000-8000-000000000001",
          "x-hub-signature-256": signGitHubBody(rawBody, ENV.HAIL_WEBHOOK_SECRET),
          "content-type": "application/json",
        },
        rawBody,
      });
      assert.equal(response.status, 202, response.body);
      const queued = await worker.jobs.list({});
      assert.deepEqual(
        queued.map((job) => [job.kind, job.threadKey, job.state]),
        [["pr.labeled", THREAD, "queued"]],
      );
    } finally {
      await worker.close();
    }
  });

  it("claims that one job, runs its handler and records the ending", async () => {
    // Another repository had this name before; it left a thread for the same number.
    await scratch.db.query(
      "INSERT INTO thread (thread_key, repo, pr, repo_id, cycle) VALUES ($1, 'octo-org/widgets', 7, '999', 5)",
      [THREAD],
    );
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    const job = only(await jobs(), "pr.labeled");
    assert.equal(job.state, "done");
    assert.ok(job.outcome !== null, "a finished job carries its typed outcome");
    const [seen] = await new PgWorkerPresenceStore(scratch.db).list();
    assert.ok(seen !== undefined, "the process signed in");
    assert.deepEqual([seen.mode, seen.alive, seen.endedAt === null], ["once", false, false]);
    const worker = await compose();
    try {
      assert.ok(await worker.deps.optIns.get(THREAD), "the opt-in the router wrote is in Postgres");
      const thread = await worker.deps.threads.get(THREAD);
      assert.deepEqual(
        [thread?.repoId, thread?.cycle],
        [String(REPO_ID), 0],
        "a thread of its own",
      );
      await assert.rejects(
        worker.deps.optIns.open(THREAD, new Date().toISOString()),
        OwnershipLostError,
        "outside a job that holds the repository, a write is refused",
      );
      const limits = await worker.db.query<{ value: unknown }>(
        "SELECT value FROM runtime_config WHERE key = 'queue.limits'",
      );
      assert.deepEqual(
        limits.rows[0]?.value,
        {
          heavyTotal: 8,
          defaultRepo: { heavy: 1, sync: 1 },
          perRepo: { "octo-org/widgets": { heavy: 4, sync: 1 } },
        },
        "the worker claimed under the configured limits, shared through the database",
      );
    } finally {
      await worker.close();
    }
    assert.deepEqual(
      await once(),
      { claimed: 0, failed: 0 },
      "once with an empty queue claims nothing and exits",
    );
  });

  it("ends a step this worker cannot carry out as failed, with its notice job in the same write", async () => {
    const worker = await compose();
    try {
      await queueOf(worker).enqueue({
        kind: "run.update-branch",
        threadKey: THREAD,
        dedupeKey: `${THREAD}:run.update-branch`,
        payload: { headSha: HEAD },
      });
    } finally {
      await worker.close();
    }
    const offered = new Set(["workspace"] as const);
    // A worker that offers a workspace does not start without its two directories.
    const root = await makeTempRoot();
    try {
      const [work, host] = [path.join(root.dir, "work"), path.join(root.dir, "host")];
      await mkdir(work);
      await mkdir(host);
      const settings = {
        ...config,
        workspace: { ...config.workspace, root: work, host_root: host },
      };
      const ended = await once(offered, settings);
      assert.deepEqual(ended, { claimed: 1, failed: 1 }, "it reports its failed job");
    } finally {
      await root.dispose();
    }
    const all = await jobs();
    const failed = only(all, "run.update-branch");
    assert.equal(failed.state, "failed");
    assert.equal(failed.outcome?.reason, "handler-error");
    const notice = only(all, "run.notice");
    assert.equal(notice.state, "queued", "the follow-up exists as soon as the failure does");
    assert.equal(notice.payload["failedJobId"], failed.id);
  });

  it("runs the notice through the real handler: effect.would is logged and nothing is sent", async () => {
    lines.length = 0;
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    const notice = only(await jobs(), "run.notice");
    assert.equal(notice.state, "done");
    assert.equal(notice.outcome?.reason, "shadowed");

    const would = events().filter((line) => line.event === "effect.would");
    assert.equal(would.length, 1, "exactly one write was held back");
    assert.equal(would[0]?.["op"], "comments.post");
    assert.equal(would[0]?.["repo"], "octo-org/widgets");

    // NOTHING was sent: every request the adapter made is a read of the pull request.
    assert.ok(
      network.seen.length > 0,
      "the handler must have read the pull request from the forge",
    );
    for (const request of network.seen) {
      assert.equal(request.method, "GET", `a ${request.method} request reached the forge`);
      assert.ok([PULL_URL, REPO_URL].includes(request.url), request.url);
    }
  });

  it("keeps its state across runs: a repeated notice is recognised by a new process", async () => {
    const [first] = (await jobs()).filter((job) => job.kind === "run.notice");
    assert.ok(first !== undefined);
    const alice = { login: "alice", id: "101" };
    const worker = await compose();
    try {
      await queueOf(worker).enqueue({
        kind: "run.notice",
        threadKey: THREAD,
        dedupeKey: `${THREAD}:run.notice:again`,
        payload: first.payload,
      });
      await holdsOf(worker).place(THREAD, "hold-1", "invented hold", alice);
    } finally {
      await worker.close();
    }
    lines.length = 0;
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    assert.equal(
      events().filter((line) => line.event === "effect.would").length,
      0,
      "the effect recorded by the earlier run stops this one from repeating it",
    );
    const next = await compose();
    try {
      const held = await next.deps.holds.active(THREAD);
      assert.deepEqual(
        held.map((hold) => hold.id),
        ["hold-1"],
        "a hold outlives the process",
      );
      assert.ok(await holdsOf(next).lift(THREAD, "hold-1", alice));
    } finally {
      await next.close();
    }
  });

  it("tells the operator when a notice job fails, because the pull request will not say it", async () => {
    await scratch.db.query("DELETE FROM job");
    const setup = await compose();
    try {
      await queueOf(setup).enqueue({
        kind: "run.notice",
        threadKey: THREAD,
        dedupeKey: `${THREAD}:run.notice:unknown`,
        payload: { notice: "no-such-notice", reason: "invented", headSha: HEAD },
      });
    } finally {
      await setup.close();
    }
    lines.length = 0;
    assert.deepEqual(await once(), { claimed: 1, failed: 1 });
    const [lost, ...more] = events().filter((line) => line.event === "notice.failed");
    assert.deepEqual(more, []);
    assert.equal(lost?.["thread_key"], THREAD);
    assert.equal(lost["notice"], "no-such-notice");
    assert.equal((await jobs()).length, 1, "and it still gets no notice of its own");
  });

  it("leaves a notice to the instance that took the repository over before it was posted", async () => {
    await scratch.db.query("DELETE FROM job; DELETE FROM effect");
    const setup = await compose();
    try {
      await queueOf(setup).enqueue({
        kind: "run.notice",
        threadKey: THREAD,
        dedupeKey: `${THREAD}:run.notice:taken`,
        payload: { notice: "job-failed", reason: "invented", headSha: HEAD },
      });
    } finally {
      await setup.close();
    }
    lines.length = 0;
    // Another instance takes the lease over while this one reads the pull request.
    const taking: typeof network.fetch = async (url, init) => {
      if (url === PULL_URL) {
        await scratch.db.query(
          "UPDATE repo_ownership SET instance_id = 'hail-other', epoch = epoch + 1",
        );
      }
      return network.fetch(url, init);
    };
    const first = await (await compose(scratch.schema, { fetch: taking })).run();
    assert.deepEqual([first.claimed, first.failed], [1, 0]);
    const waiting = only(await jobs(), "run.notice");
    assert.deepEqual([waiting.state, waiting.attempts], ["queued", 0]);
    const would = () => events().filter((line) => line.event === "effect.would").length;
    assert.equal(would(), 0);

    // The repository changes hands again: whoever holds it now tells people, once.
    await scratch.db.query("DELETE FROM repo_ownership; UPDATE job SET available_at = now()");
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    assert.equal(only(await jobs(), "run.notice").outcome?.reason, "shadowed");
    assert.equal(would(), 1);
  });

  /**
   * A loop-mode worker that gets `requests` stop requests while a job for a
   * new pull request is inside the loop governor, which then answers or, as
   * an interrupted step does, throws. Returns the job as the run left it.
   */
  const stopDuringAJob = async (
    number: number,
    requests: number,
    answer: () => ReturnType<HandlerDeps["loopGovernor"]>,
  ): Promise<Job | undefined> => {
    let requestStop = (): void => assert.fail("the worker listens for no stop request");
    const worker = await compose(scratch.schema, {
      mode: "loop",
      onStop: (listener) => {
        requestStop = listener;
        return () => undefined;
      },
      loopGovernor: async () => {
        for (let sent = 0; sent < requests; sent += 1) requestStop();
        await new Promise((resolve) => setImmediate(resolve));
        return answer();
      },
    });
    const threadKey = `octo-org/widgets#${String(number)}`;
    const { jobId } = await queueOf(worker).enqueue({
      kind: "pr.opened",
      threadKey,
      dedupeKey: `${threadKey}:pr.opened`,
      payload: {},
    });
    await worker.run();
    return (await jobs()).find((job) => job.id === jobId);
  };

  it(
    "drains on the first stop request: the job in flight runs to its end",
    { timeout: 60_000 },
    async () => {
      const job = await stopDuringAJob(8, 1, () => Promise.resolve({ action: "continue" }));
      assert.equal(job?.state, "done");
    },
  );

  it(
    "interrupts on the second: the job goes back with its attempt refunded",
    { timeout: 60_000 },
    async () => {
      const job = await stopDuringAJob(9, 2, () => Promise.reject(new Error("interrupted")));
      assert.equal(job?.state, "queued");
      assert.equal(job.attempts, 0);
    },
  );

  it(
    "spends the retry budget of a failed attempt after the handler has ended",
    { timeout: 60_000 },
    async () => {
      const job = await stopDuringAJob(10, 1, () => Promise.reject(new TransientError("invented")));
      assert.equal(job?.state, "queued");
      assert.equal(job.attempts, 1);
      const spent = await scratch.db.query(
        "SELECT 1 FROM retry_budget WHERE thread_key = $1 AND counter = 'attempt'",
        ["octo-org/widgets#10"],
      );
      assert.equal(spent.rows.length, 1);
    },
  );

  it(
    "holds a name that was given to another repository until it is confirmed, without a restart",
    { timeout: 60_000 },
    async () => {
      await scratch.db.query("DELETE FROM job");
      const NEW_ID = 22;
      const repository = { id: REPO_ID, full_name: "octo-org/widgets", default_branch: "main" };
      const taken = { ref: "main", sha: "b".repeat(40), repo: { ...repository, id: NEW_ID } };
      const forge = memoryFetch({
        [`GET ${REPO_URL}`]: repository,
        [`GET ${REPO_URL}/pulls/20`]: pullJson({ number: 20, user: ALICE, base: taken }),
        [`GET ${REPO_URL}/pulls/21`]: pullJson({ number: 21, user: ALICE, base: taken }),
      });
      let requestStop = (): void => assert.fail("the worker listens for no stop request");
      const worker = await compose(
        scratch.schema,
        {
          mode: "loop",
          fetch: forge.fetch,
          onStop: (listener) => {
            requestStop = listener;
            return () => undefined;
          },
        },
        { ...config, routing: { ...config.routing, lease_ttl: "3s" } },
      );
      const running = worker.run();
      const queue = async (number: number): Promise<string> => {
        const threadKey = `octo-org/widgets#${String(number)}`;
        const dedupeKey = `${threadKey}:pr.opened`;
        const kind = "pr.opened";
        return (await queueOf(worker).enqueue({ kind, threadKey, dedupeKey, payload: {} })).jobId;
      };
      const until = async (sql: string, params: string[]): Promise<void> => {
        while ((await scratch.db.query(sql, params)).rows.length === 0) await sleep(100);
      };
      try {
        // Its own lease: an earlier test leaves one behind that is released.
        await until(
          "SELECT 1 FROM repo_ownership WHERE repo_id LIKE $1 AND expires_at > clock_timestamp()",
          [`%#id:${REPO_ID}`],
        );
        repository.id = NEW_ID;
        // This job finds out: its write is refused, because the pull request is another repository's.
        await queue(20);
        await until("SELECT 1 FROM runtime_config WHERE value->>'seen' LIKE $1", [
          `%#id:${NEW_ID}`,
        ]);
        const next = await queue(21);
        await sleep(2_500);
        const untouched = await scratch.db.query(
          "SELECT state, attempts, (SELECT count(*)::int FROM repo_ownership WHERE repo_id LIKE $2) AS leases FROM job WHERE id = $1::bigint",
          [next, `%#id:${NEW_ID}`],
        );
        assert.deepEqual(untouched.rows, [{ state: "queued", attempts: 0, leases: 0 }]);
        const name = "main:octo-org/widgets";
        assert.equal(
          await confirmRepoId(scratch.db, name, String(NEW_ID), "cli:alice"),
          "confirmed",
        );
        await until("SELECT 1 FROM repo_ownership WHERE repo_id LIKE $1", [`%#id:${NEW_ID}`]);
        await until("SELECT 1 FROM job WHERE id = $1::bigint AND state = 'done'", [next]);
      } finally {
        requestStop();
        await running;
        await scratch.db.query("DELETE FROM runtime_config");
      }
      const threads = await scratch.db.query(
        "SELECT thread_key, repo_id FROM thread WHERE pr IN (20, 21)",
      );
      assert.deepEqual(threads.rows, [
        { thread_key: "octo-org/widgets#21", repo_id: String(NEW_ID) },
      ]);
    },
  );

  it("does the scheduled work that is due, at the end of a run and beside the jobs of a loop", async () => {
    const oldDelivery = () =>
      scratch.db.query(
        "INSERT INTO delivery (delivery_guid, event, received_at) VALUES ('old', 'push', now() - interval '60 days')",
      );
    const old = async () =>
      (await scratch.db.query("SELECT 1 FROM delivery WHERE delivery_guid = 'old'")).rows.length;
    const begun = () =>
      events().filter(({ event, task }) => event === "tick.done" && task === "retention");
    await scratch.db.query("TRUNCATE scheduled_task");
    await oldDelivery();
    lines.splice(0);
    await once();
    assert.equal(await old(), 0, "run-once cleans the database at its end");
    await oldDelivery();
    await once();
    assert.equal(await old(), 1, "and the next one finds that it is not due");
    assert.equal(begun().length, 1);

    await scratch.db.query("UPDATE scheduled_task SET started_at = now() - interval '2 hours'");
    let requestStop = (): void => assert.fail("the worker listens for no stop request");
    const loop = await compose(scratch.schema, {
      mode: "loop",
      onStop: (listener) => {
        requestStop = listener;
        return () => undefined;
      },
    });
    const ended = loop.run();
    while (begun().length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await old(), 0);
    requestStop();
    await ended;
    assert.equal(begun().length, 2);
  });

  it("plans a review on a worker with short capabilities, with the real loop governor", async () => {
    await scratch.db.query("DELETE FROM job");
    const threadKey = "octo-org/widgets#12";
    // Its database and forges; it runs no job. The governor gets no roots, no tracker and no git.
    const parts = await compose();
    try {
      const { db, forges, log } = parts;
      const governor = await composeLoopGovernor({
        ...{ config, db, forges, log, clock: systemClock },
        stores: createStateStores(db, forges, fence),
        effects: new PgEffectLedger(db, { fence }),
      });
      const questions: unknown[] = [];
      const worker = await compose(scratch.schema, {
        capabilities: new Set(),
        loopGovernor: (question) => {
          questions.push([question.step, question.planning]);
          return governor(question);
        },
      });
      await queueOf(worker).enqueue({
        kind: "pr.opened",
        threadKey,
        dedupeKey: `${threadKey}:pr.opened`,
        payload: {},
      });
      const { claimed, failed } = await worker.run();
      assert.deepEqual({ claimed, failed }, { claimed: 1, failed: 0 });
      assert.deepEqual(questions, [["review", true]]);
    } finally {
      await parts.close();
    }
    const all = await jobs();
    assert.equal(only(all, "pr.opened").state, "done");
    assert.equal(only(all, "run.internal-review").state, "queued", "left for a worker with agents");
    assert.equal(all.length, 2);
  });

  it("hands a check event about a commit to the pull request whose loop is under way there", async () => {
    const worker = await compose();
    try {
      await queueOf(worker).enqueue({
        kind: "check_suite",
        threadKey: "octo-org/widgets",
        dedupeKey: `octo-org/widgets:check_suite:${HEAD}`,
        payload: { headSha: HEAD },
      });
    } finally {
      await worker.close();
    }
    // The event about the repository, then the one about the pull request, each under the lease.
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    const handed = (await jobs()).filter((job) => job.kind === "check_suite");
    assert.deepEqual(handed.map((job) => [job.threadKey, job.state, job.outcome?.reason]).sort(), [
      ["octo-org/widgets#12", "done", "job"],
      ["octo-org/widgets", "done", "checks-reported"],
    ]);
  });

  it("defers a job as often as jobs.max_deferrals says, then stops it with one notice", async () => {
    assert.equal(config.jobs.max_deferrals, 200);
    const threadKey = "octo-org/widgets#13";
    /** One run that finds the agents paused, for a job that was deferred `requeues` times before. */
    const pausedAfter = async (requeues: number): Promise<{ failed: number; all: Job[] }> => {
      await scratch.db.query("DELETE FROM job");
      const worker = await compose(scratch.schema, {
        loopGovernor: () => Promise.reject(new RunnersPausedError("invented pause")),
      });
      await queueOf(worker).enqueue({
        kind: "pr.opened",
        threadKey,
        dedupeKey: `${threadKey}:pr.opened`,
        payload: {},
      });
      await scratch.db.query("UPDATE job SET requeues = $1", [requeues]);
      const { failed } = await worker.run();
      return { failed, all: await jobs() };
    };

    const before = await pausedAfter(199);
    assert.equal(before.failed, 0);
    assert.deepEqual(
      before.all.map(({ kind, state }) => [kind, state]),
      [["pr.opened", "queued"]],
    );

    const at = await pausedAfter(200);
    assert.equal(at.failed, 1, "the run says that a job failed");
    const stopped = only(at.all, "pr.opened");
    assert.equal(stopped.state, "failed");
    assert.equal(stopped.outcome?.reason, "requeue-limit");
    const notice = only(at.all, "run.notice");
    assert.equal(notice.state, "queued");
    assert.equal(notice.payload["failedJobId"], stopped.id);
  });

  it("does not claim a job while another instance holds the repository", async () => {
    const worker = await compose();
    let jobId: string;
    try {
      // Another instance takes the lease after this one released it at the end of its last run.
      const ownership = createRepoOwnershipStore(worker.db, "other-process");
      const key = repoOwnershipId(worker.forges.get("main").instance, { id: String(REPO_ID) });
      assert.ok(key !== null);
      assert.equal(await ownership.owner(key), null, "a finished run releases its leases");
      assert.ok((await ownership.claim(key, "hail-other", 3_600_000)).held);
      const queued = await queueOf(worker).enqueue({
        kind: "run.merge",
        threadKey: THREAD,
        dedupeKey: `${THREAD}:run.merge:second`,
        payload: { headSha: HEAD },
      });
      jobId = queued.jobId;
      // The same instance serves a repository that this configuration does not list.
      const other = repoOwnershipId(worker.forges.get("main").instance, { id: "990" });
      assert.ok(other !== null && (await ownership.claim(other, "hail-other", 3_600_000)).held);
      await worker.db.query(
        "INSERT INTO repo_name (forge, repo_id, repo, held) VALUES ('', '990', 'octo-org/unlisted', true)",
      );
      const threadKey = "octo-org/unlisted#1";
      const theirs = { kind: "run.merge", threadKey, dedupeKey: `${threadKey}:run.merge` } as const;
      await queueOf(worker).enqueue({ ...theirs, payload: { headSha: HEAD } });
    } finally {
      await worker.close();
    }
    lines.length = 0;
    assert.deepEqual(await once(), { claimed: 0, failed: 0 });
    const after = (await jobs()).find((job) => job.id === jobId);
    assert.equal(after?.state, "queued", "the job is not consumed");
    assert.equal(after.attempts, 0, "and spends nothing");
    const theirs = (await jobs()).find((job) => job.threadKey === "octo-org/unlisted#1");
    assert.deepEqual([theirs?.state, theirs?.attempts], ["queued", 0], "not listed here either");
    const waiting = events().find((line) => line.event === "worker.claim.waiting");
    assert.deepEqual(waiting?.["reasons"], ["not_owned"], "the log says why");
    assert.ok(events().some((line) => line.event === "ownership.denied"));
  });

  it("never lets a credential reach a log line", () => {
    const everything = lines.join("\n") + warnings.join("\n");
    for (const value of [...Object.values(ENV), testDatabaseUrl()]) {
      assert.ok(!everything.includes(value), "a credential was logged");
    }
  });
});
