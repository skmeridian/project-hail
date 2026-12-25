import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { exhaustedNotice } from "../../src/cli/compose/exhaustedNotice.js";
import { composeWorker } from "../../src/cli/compose/root.js";
import type { ComposedWorker, ComposeWorkerOptions } from "../../src/cli/compose/root.js";
import { ComposeError, systemClock } from "../../src/cli/compose/runtime.js";
import type { HostRuntime } from "../../src/cli/compose/runtime.js";
import { parseConfig } from "../../src/config/parse.js";
import { connectDb } from "../../src/core/db.js";
import { repoOwnershipId } from "../../src/core/ownership.js";
import { OwnershipLostError, unfenced } from "../../src/core/ownershipFence.js";
import { PgHoldStore } from "../../src/core/holds.js";
import { PgJobStore } from "../../src/core/queue.js";
import { TransientError } from "../../src/core/types.js";
import { readMigrations } from "../../src/core/migrate.js";
import { createRepoOwnershipStore } from "../../src/core/ownershipPg.js";
import { createProcessedEventStore } from "../../src/core/processedEventsPg.js";
import type { Job } from "../../src/core/types.js";
import { signGitHubBody } from "../../src/forge/github/signature.js";
import type { HandlerDeps } from "../../src/pipeline/handlers/deps.js";
import { createWebhookHandler } from "../../src/webhook/handler.js";
import { minimal } from "../config/fixtures.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { HEAD, pullJson } from "../forge/github/restFixtures.js";
import { pullRequestBody } from "../forge/github/webhookFixtures.js";
import { memoryFetch, testRuntime } from "../cli/support.js";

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

/** Where agents would work and where only the host writes. Created for the one worker that takes agent jobs. */
const ROOTS = mkdtempSync(path.join(tmpdir(), "hail-e2e-"));

const config = parseConfig(
  minimal({
    workspace: {
      root: path.join(ROOTS, "work"),
      host_root: path.join(ROOTS, "host"),
      accept_detection_only: true,
    },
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
    defaults: {
      trust: { maintainers: [{ id: "101", login: "alice" }] },
      roles: { review: { agents: ["helper"] }, fix: { agents: ["helper"] } },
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
    [`GET ${REPO_URL}/pulls/11`]: pullJson({ number: 11, user: ALICE }),
  });
  const lines: string[] = [];
  const warnings: string[] = [];

  before(async () => {
    mkdirSync(path.join(ROOTS, "work"));
    mkdirSync(path.join(ROOTS, "host"));
    scratch = await openTestDb();
  });
  after(async () => {
    rmSync(ROOTS, { recursive: true, force: true });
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
  ): Promise<{ claimed: number; failed: number }> => {
    const { claimed, failed } = await (await compose(scratch.schema, { capabilities })).run();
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
    } finally {
      await worker.close();
    }
    assert.deepEqual(
      await once(),
      { claimed: 0, failed: 0 },
      "once with an empty queue claims nothing and exits",
    );
  });

  it("ends a step nobody implements as failed, with its notice job in the same write", async () => {
    const worker = await compose();
    try {
      await queueOf(worker).enqueue({
        kind: "run.cleanup-workspace",
        threadKey: THREAD,
        dedupeKey: `${THREAD}:run.cleanup-workspace`,
        payload: { headSha: HEAD },
      });
    } finally {
      await worker.close();
    }
    const offered = new Set(["workspace"] as const);
    assert.deepEqual(await once(offered), { claimed: 1, failed: 1 }, "it reports its failed job");
    const all = await jobs();
    const failed = only(all, "run.cleanup-workspace");
    assert.equal(failed.state, "failed");
    assert.equal(failed.outcome?.reason, "unhandled");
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
    "serves another repository that was given the name, without a restart",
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
        await until("SELECT 1 FROM repo_ownership WHERE repo_id LIKE $1", [`%#id:${REPO_ID}`]);
        repository.id = NEW_ID;
        // This job finds out: its write is refused, because the pull request is another repository's.
        await queue(20);
        await until("SELECT 1 FROM repo_ownership WHERE repo_id LIKE $1", [`%#id:${NEW_ID}`]);
        const next = await queue(21);
        await until("SELECT 1 FROM job WHERE id = $1::bigint AND state = 'done'", [next]);
      } finally {
        requestStop();
        await running;
      }
      const threads = await scratch.db.query(
        "SELECT thread_key, repo_id FROM thread WHERE pr IN (20, 21)",
      );
      assert.deepEqual(threads.rows, [
        { thread_key: "octo-org/widgets#21", repo_id: String(NEW_ID) },
      ]);
    },
  );

  it(
    "ends a job that plans the next step once, and the next step runs",
    { timeout: 60_000 },
    async () => {
      // The ending and the job it plans are one fenced write, made after the handler returned. If the
      // fence did not reach it, the job would be handed back and run again, for ever and without a word.
      await scratch.db.query("DELETE FROM job");
      const threadKey = "octo-org/widgets#11";
      const worker = await compose(scratch.schema, {
        mode: "drain",
        capabilities: new Set(["workspace", "agent"]),
      });
      await queueOf(worker).enqueue({
        kind: "pr.opened",
        threadKey,
        dedupeKey: `${threadKey}:pr.opened`,
        payload: {},
      });
      lines.length = 0;
      const summary = await worker.run();
      const all = (await jobs()).sort((a, b) => Number(a.id) - Number(b.id));
      assert.deepEqual(
        all.map(({ kind, state, attempts }) => ({ kind, state, attempts })),
        [
          { kind: "pr.opened", state: "done", attempts: 1 },
          // No agent is composed in this build: the review was started, and it fails with a notice.
          { kind: "run.internal-review", state: "failed", attempts: 1 },
          { kind: "run.notice", state: "done", attempts: 1 },
        ],
      );
      const starts = events().filter((line) => line.event === "job.start");
      assert.deepEqual(
        starts.map((line) => line["kind"]),
        ["pr.opened", "run.internal-review", "run.notice"],
      );
      assert.equal(summary.claimed, 3);
    },
  );

  it("leaves a job alone, attempt refunded, while another instance holds the repository", async () => {
    const worker = await compose();
    let jobId: string;
    try {
      // Another instance takes the lease after this one released it at the end of its last run.
      const ownership = createRepoOwnershipStore(worker.db);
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
    } finally {
      await worker.close();
    }
    lines.length = 0;
    assert.deepEqual(await once(), { claimed: 1, failed: 0 });
    const after = (await jobs()).find((job) => job.id === jobId);
    assert.equal(after?.state, "queued", "the job is not consumed");
    assert.equal(after.attempts, 0, "and its attempt is refunded");
    assert.ok(events().some((line) => line.event === "ownership.not-now"));
    assert.ok(events().some((line) => line.event === "ownership.denied"));
  });

  it("never lets a credential reach a log line", () => {
    const everything = lines.join("\n") + warnings.join("\n");
    for (const value of [...Object.values(ENV), testDatabaseUrl()]) {
      assert.ok(!everything.includes(value), "a credential was logged");
    }
  });
});
