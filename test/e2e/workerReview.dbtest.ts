// What an operator gets from `hail poll --once` and `hail worker`: the real
// commands with their real defaults, against Postgres, a code host answering
// over HTTP, real git behind it, and a script as the agent. The repository is
// in shadow mode, so nothing may be written to the code host.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { runtimeOf } from "../../src/cli/commands/worker.js";
import { composeWorker } from "../../src/cli/compose/root.js";
import { systemClock } from "../../src/cli/compose/runtime.js";
import { runCli } from "../../src/cli/run.js";
import { loadConfig } from "../../src/config/load.js";
import { nodeConfigFiles } from "../../src/config/nodeFiles.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import { signGitHubBody } from "../../src/forge/github/signature.js";
import { testContext } from "../cli/support.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { pullJson } from "../forge/github/restFixtures.js";
import { issueCommentBody } from "../forge/github/webhookFixtures.js";
import { makeOrigin, makeTempRoot } from "../workspace/support/harness.js";
import type { TempRoot } from "../workspace/support/harness.js";
import { startFakeGitHub } from "./support/fakeGitHub.js";
import type { FakeGitHub } from "./support/fakeGitHub.js";

const AGENT = fileURLToPath(new URL("../cli/compose/fixtures/fakeAgent.mjs", import.meta.url));
const SLUG = "octo-org/widgets";
const BRANCH = "feature/widget";
const SOURCE = "const widget = 1;\nconst size = 2;\n";
const CREDENTIAL = "invented-bot-credential-value";
const WEBHOOK_SECRET = "invented-webhook-secret-value";
const READER = "invented-read-only-value";
const PAGE = { hasNextPage: false, endCursor: null };

/** A comment as GraphQL returns it. */
interface CommentNode {
  readonly databaseId: number;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly author: {
    readonly __typename: string;
    readonly login: string;
    readonly databaseId: number;
  };
}

/** The same comments as REST returns them, by path. */
const restComments = (comments: readonly CommentNode[]): Record<string, unknown> =>
  Object.fromEntries(
    comments.map(({ databaseId, body, createdAt, updatedAt, author }) => [
      `/repos/${SLUG}/issues/comments/${String(databaseId)}`,
      {
        ...{ id: databaseId, body, created_at: createdAt, updated_at: updatedAt },
        user: { login: author.login, id: author.databaseId, type: author.__typename },
      },
    ]),
  );

describe("hail worker with an agent, in shadow mode", () => {
  let root: TempRoot;
  let github: FakeGitHub;
  let scratch: TestDb;
  let head: string;
  let record: string;
  let configFile: string;
  /** Comments on the pull request, as GraphQL nodes. A test adds one to play the reviewer. */
  const comments: CommentNode[] = [];
  let pull: Record<string, unknown>;
  /** The pull request's place in the merge queue, as GraphQL returns it. */
  let queueEntry: Record<string, unknown> | null = null;
  /** The required check at the head. A test changes it to play the CI system. */
  let build: Record<string, unknown>;
  /** What git must send; undefined while the repository is public. */
  let gitPassword: string | undefined;
  /** How many requests the code host says are left; undefined: nearly all. */
  let requestsLeft: number | undefined;

  before(async () => {
    root = await makeTempRoot();
    scratch = await openTestDb();
    const origin = await makeOrigin(root);
    const base = await origin.branch(BRANCH, "main");
    head = await origin.commit(BRANCH, { "src/widget.ts": SOURCE }, "add a widget");
    // GitHub keeps every pull request's head under a ref of its own; measuring reads that one.
    await root.git.run(["push", "--quiet", "origin", `${head}:refs/pull/7/head`], {
      cwd: origin.seed,
    });
    const repo = { full_name: SLUG };
    pull = pullJson({
      user: { login: "alice", id: 101, type: "User" },
      head: { ref: BRANCH, sha: head, repo },
      base: { ref: "main", sha: base, repo },
      labels: [{ name: "hail" }],
      changed_files: 1,
      additions: 2,
      deletions: 0,
    });
    build = {
      id: 1,
      name: "build",
      head_sha: head,
      status: "completed",
      conclusion: "success",
      started_at: "2026-01-02T00:00:00Z",
      completed_at: "2026-01-02T00:01:00Z",
      app: { id: 4242, slug: "example-ci", name: "Example CI" },
      check_suite: { id: 2 },
    };
    const file = { filename: "src/widget.ts", status: "added", additions: 2, deletions: 0 };
    const patch = "@@ -0,0 +1,2 @@\n+const widget = 1;\n+const size = 2;";
    const diff = `diff --git a/src/widget.ts b/src/widget.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/widget.ts\n${patch}\n`;
    github = await startFakeGitHub({
      gitDir: origin.url,
      get gitPassword() {
        return gitPassword;
      },
      get requestsLeft() {
        return requestsLeft;
      },
      rest: (requested, accept) =>
        ({
          "/repos/octo-org/gadgets": {
            ...{ id: 12, full_name: "octo-org/gadgets", default_branch: "main" },
          },
          [`/repos/${SLUG}`]: { id: 11, full_name: SLUG, default_branch: "main" },
          [`/repos/${SLUG}/pulls`]: [pull],
          [`/repos/${SLUG}/pulls/7`]: accept.includes("diff") ? diff : pull,
          [`/repos/${SLUG}/pulls/7/files`]: [{ ...file, changes: 2, patch }],
          [`/repos/${SLUG}/pulls/7/reviews`]: [],
          [`/repos/${SLUG}/pulls/7/commits`]: [
            { sha: head, parents: [{ sha: base }], commit: { message: "add a widget" } },
          ],
          [`/repos/${SLUG}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { sha: base } },
          [`/repos/${SLUG}/commits/${head}/check-runs`]: { total_count: 1, check_runs: [build] },
          [`/repos/${SLUG}/commits/${head}/statuses`]: [],
          [`/repos/${SLUG}/branches/main`]: { protected: false },
          [`/repos/${SLUG}/rules/branches/main`]: [],
          [`/repos/${SLUG}/actions/runs`]: { total_count: 0, workflow_runs: [] },
          ...restComments(comments),
        })[requested],
      graphql: (query) => {
        if (query.includes("dequeuePullRequest")) {
          queueEntry = null;
          return { dequeuePullRequest: { mergeQueueEntry: null } };
        }
        return {
          repository: {
            pullRequest: {
              id: "PR_node7",
              mergeQueueEntry: queueEntry,
              headRefOid: head,
              isDraft: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isInMergeQueue: false,
              reviewDecision: null,
              latestOpinionatedReviews: { pageInfo: PAGE, nodes: [] },
              reviewThreads: { pageInfo: PAGE, nodes: [] },
            },
            issueOrPullRequest: {
              __typename: "PullRequest",
              comments: { pageInfo: PAGE, nodes: comments },
              labels: { pageInfo: PAGE, nodes: [{ name: "hail" }] },
              timelineItems: {
                pageInfo: PAGE,
                nodes: query.includes("LABELED_EVENT")
                  ? [
                      {
                        createdAt: "2026-01-02T00:00:00Z",
                        actor: { __typename: "User", login: "alice", databaseId: 101 },
                        label: { name: "hail" },
                      },
                    ]
                  : [],
              },
            },
          },
        };
      },
    });
    record = path.join(root.dir, "seen.jsonl");
    await writeFile(
      path.join(root.dir, "helper.json"),
      JSON.stringify({
        command: process.execPath,
        prompt: { via: "stdin" },
        args: [[AGENT, "review", record]],
        profiles: { "read-only": { enforcement: "sandboxed" } },
        auth: { api_key_env: ["EXAMPLE_AGENT_KEY"], "api-key": {} },
        output: { format: "text", final: { from: ["stdout"] } },
      }),
    );
    const workspace = { root: path.join(root.dir, "work"), host_root: path.join(root.dir, "host") };
    await mkdir(workspace.root);
    await mkdir(workspace.host_root);
    configFile = path.join(root.dir, "hail.config.yaml");
    // JSON is YAML.
    await writeFile(
      configFile,
      JSON.stringify({
        version: 1,
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL", hook: "env:HAIL_WEBHOOK_SECRET" },
        routing: { instance_id: "hail-e2e" },
        forges: {
          main: {
            kind: "github",
            base_url: github.apiUrl,
            auth: { type: "token", token: "${secret:bot}" },
            bot_id: "4000",
            webhook: { enabled: true, secret: "${secret:hook}" },
            polling: { enabled: true },
          },
        },
        // The adapter is a path relative to this file, not to the working directory.
        agents: { helper: { type: "cli", adapter: "helper.json", auth: { mode: "api-key" } } },
        workspace: { ...workspace, accept_detection_only: true, min_free_disk: "1B" },
        defaults: {
          trust: { maintainers: [{ id: "101", login: "alice" }] },
          roles: { review: { agents: ["helper"] } },
          fix: { enabled: false },
          checks: { required: [{ name: "build", source: "app:4242" }] },
          consent: { mode: "label", label: "hail" },
        },
        repos: { [SLUG]: { mode: "shadow" } },
      }),
    );
  });
  beforeEach(async () => {
    await scratch.db.query(
      "TRUNCATE job, delivery, processed_event, poll_cursor, scan_result, verdict, step_budget, effect, thread_wait, shadow_decision, thread CASCADE",
    );
    await writeFile(record, "");
    github.seen.splice(0);
    github.gitPasswords.splice(0);
  });
  after(async () => {
    await github.close();
    await scratch.close();
    await root.dispose();
  });

  /** What `main.ts` passes, except for the environment, the sinks and the stop signals. */
  const contextOf = () =>
    testContext({
      env: {
        ...process.env,
        HAIL_BOT_CREDENTIAL: CREDENTIAL,
        HAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
        HAIL_READ_CREDENTIAL: READER,
        HAIL_DATABASE_URL: testDatabaseUrl(),
      },
      files: nodeConfigFiles,
      connectDb,
      readMigrations: () => readMigrations(),
      fetch: (url, init) => fetch(url, init),
      clock: systemClock,
    });
  const hail = async (...argv: string[]): Promise<{ code: number; text: string }> => {
    const { context, out, err } = contextOf();
    const code = await runCli(
      [...argv, "--config", configFile, "--schema", scratch.schema],
      context,
    );
    return { code, text: out() + err() };
  };
  /** Drains the queue with a governor that lets every round start: the one replaced part besides the outside world. */
  const jobs = async (): Promise<unknown[]> =>
    (
      await scratch.db.query(
        "SELECT kind, state, attempts::int, outcome->>'reason' AS reason FROM job ORDER BY id",
      )
    ).rows;
  const eventsOf = (text: string): Record<string, unknown>[] =>
    text
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const agentRuns = async (): Promise<Record<string, unknown>[]> =>
    (await readFile(record, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const assertNothingWritten = (text: string): void => {
    assert.deepEqual(
      github.seen.filter((request) => request.write),
      [],
    );
    assert.deepEqual(github.unknown, []);
    for (const secret of [CREDENTIAL, READER]) assert.ok(!text.includes(secret));
  };
  /** Runs `hail serve` on a free port, without the credential of the bot, until `use` is done. Returns its output. */
  const withServer = async (use: (url: string) => Promise<void>): Promise<string> => {
    const { context, out, err } = contextOf();
    let stop = (): void => undefined;
    const asked = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const argv = ["serve", "--port", "0", "--config", configFile, "--schema", scratch.schema];
    const serving = runCli(argv, {
      ...context,
      env: { ...context.env, HAIL_BOT_CREDENTIAL: undefined },
      onStop: (listener) => {
        void asked.then(listener);
        return () => undefined;
      },
    });
    const listening = () => eventsOf(out()).find((line) => line["event"] === "server.listening");
    try {
      while (listening() === undefined) {
        const ended = await Promise.race([serving, systemClock.sleep(20)]);
        assert.equal(ended, undefined, err());
      }
      await use(`http://127.0.0.1:${String(listening()?.["port"])}`);
    } finally {
      stop();
      assert.equal(await serving, 0, err());
    }
    return out() + err();
  };
  const send = async (
    url: string,
    event: string,
    body: string,
    { id = "delivery-1", signedWith = WEBHOOK_SECRET } = {},
  ): Promise<[number, string]> => {
    const signature = signGitHubBody(new TextEncoder().encode(body), signedWith);
    const headers = {
      ...{ "content-type": "application/json", "x-github-event": event },
      ...{ "x-github-delivery": id, "x-hub-signature-256": signature },
    };
    const answer = await fetch(`${url}/webhook/main`, { method: "POST", headers, body });
    return [answer.status, ((await answer.json()) as { status: string }).status];
  };
  /** The code host reports the newest comment by webhook, to a `hail serve` of its own. */
  const deliverComment = async (): Promise<void> => {
    const comment = comments.at(-1);
    assert.ok(comment);
    const { databaseId, author, createdAt, updatedAt } = comment;
    const user = { login: author.login, id: author.databaseId, type: author.__typename };
    const times = { created_at: createdAt, updated_at: updatedAt };
    const body = JSON.stringify(
      issueCommentBody("created", {
        comment: { id: databaseId, body: comment.body, user, ...times },
        sender: user,
      }),
    );
    await withServer(async (url) => {
      const answer = await send(url, "issue_comment", body, {
        id: `comment-${String(databaseId)}`,
      });
      assert.deepEqual(answer, [202, "accepted"]);
    });
    const recorded = await scratch.db.query<{ payload: unknown }>(
      `SELECT payload FROM delivery WHERE delivery_guid = $1`,
      [`comment-${String(databaseId)}`],
    );
    assert.deepEqual(recorded.rows, [{ payload: {} }]);
  };

  it("refuses to start when an agent cannot be run, naming the agent", async () => {
    const good = await readFile(configFile, "utf8");
    try {
      await writeFile(configFile, good.replace("helper.json", "missing.json"));
      const agent = await hail("worker", "--mode", "once", "--capabilities", "agent");
      assert.equal(agent.code, 1);
      assert.match(agent.text, /worker cannot start: .*helper.*could not be read/u);
      const short = await hail("worker", "--mode", "once");
      assert.equal(short.code, 0, "a worker without agent jobs reads no adapter file");
      assert.match(short.text, /WARNING: this worker takes no agent jobs\..*--capabilities agent/u);
      assert.doesNotMatch(short.text, /names the check/u);
      const unbound = good.replace('{"name":"build","source":"app:4242"}', '"build"');
      assert.notEqual(unbound, good);
      await writeFile(configFile, unbound);
      const warned = await hail("worker", "--mode", "once");
      assert.equal(warned.code, 0, "a warning, not a refusal");
      assert.match(
        warned.text,
        /WARNING: .*octo-org\/widgets.* names the check "build" without the app/u,
      );
    } finally {
      await writeFile(configFile, good);
    }
  });

  it("polls a repository that is held for confirmation once, and then leaves it alone", async () => {
    const lease = (id: string): string => `${new URL(github.apiUrl).origin}#id:${id}`;
    const key = `repository.id:main:${SLUG}`;
    await scratch.db.query(
      "INSERT INTO runtime_config (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [key, JSON.stringify({ agreed: lease("10"), seen: lease("11") })],
    );
    try {
      assert.match((await hail("poll", "--once")).text, /"poll\.repo\.done"/u);
      const held = await hail("poll", "--once");
      assert.match(held.text, /"poll\.repo\.held"/u);
      assert.doesNotMatch(held.text, /"poll\.repo\.done"/u);
    } finally {
      await scratch.db.query("DELETE FROM runtime_config WHERE key = $1", [key]);
    }
    assert.match((await hail("poll", "--once")).text, /"poll\.repo\.done"/u);
  });

  it("reviews a labelled pull request once and posts nothing", async () => {
    assert.equal((await hail("poll", "--once")).code, 0);
    const text = (await hail("worker", "--mode", "drain", "--capabilities", "agent")).text;
    // Each job ends once and the step it planned runs: the fence reaches the ending of a job.
    const [opened, review] = await jobs();
    assert.deepEqual(
      [opened, review],
      [
        { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
        { kind: "run.internal-review", state: "done", attempts: 1, reason: "review-changes" },
      ],
      text,
    );
    const runs = await agentRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.["file"], SOURCE, "the agent saw the real head");
    assert.doesNotMatch(text, /takes no agent jobs/u);
    assert.ok(!JSON.stringify(runs[0]).includes(CREDENTIAL));
    const verdicts = await scratch.db.query("SELECT head_sha, verdict, shadow FROM verdict");
    assert.deepEqual(verdicts.rows, [{ head_sha: head, verdict: "changes", shadow: true }]);
    const held = await scratch.db.query(
      "SELECT DISTINCT kind FROM resource WHERE state <> 'released' ORDER BY kind",
    );
    // The object cache, which measuring and the review shared, and the log of the run outlive the job.
    // Both have limits of their own.
    assert.deepEqual(held.rows, [{ kind: "cache" }, { kind: "transcript" }]);
    assert.deepEqual(await readdir(path.join(root.dir, "work", "jobs")), [".hail-root"]);
    assertNothingWritten(text);
  });

  it("plans a review again whose job was lost, once, and leaves a stop that was told alone", async () => {
    assert.equal((await hail("poll", "--once")).code, 0);
    await hail("worker", "--mode", "once", "--capabilities", "agent");
    // That worker may have queued a look of its own. The test says when an hour has passed.
    await scratch.db.query("DELETE FROM job WHERE kind = 'reconcile.repo'");
    const lost = await scratch.db.query(
      "DELETE FROM job WHERE kind = 'run.internal-review' AND state = 'queued'",
    );
    assert.equal(lost.rowCount, 1);
    /** An hour passes: one worker queues the look at the repository, and the next one does it. */
    const hourPasses = async (): Promise<string> => {
      await scratch.db.query("DELETE FROM scheduled_task WHERE task = 'reconcile.enqueue'");
      await hail("worker", "--mode", "drain", "--capabilities", "agent");
      return (await hail("worker", "--mode", "drain", "--capabilities", "agent")).text;
    };
    const kinds = async () =>
      (await jobs()).map((job) => {
        const { kind, reason } = job as { kind: string; reason: string };
        return `${kind} ${reason}`;
      });

    const text = await hourPasses();
    const planned = eventsOf(text).filter(({ event }) => event === "reconcile.planned");
    assert.deepEqual(
      planned.map(({ thread_key, head: at }) => [thread_key, at]),
      [[`${SLUG}#7`, head]],
      text,
    );
    const looked = (await kinds()).filter((kind) => !kind.startsWith("run.notice"));
    assert.deepEqual(looked.slice(-4), [
      "reconcile.repo work-was-lost",
      "pr.synchronize job",
      "run.internal-review review-changes",
      "run.fixer no-fixer",
    ]);
    assert.equal((await agentRuns()).length, 1, "one review");

    const later = await hourPasses();
    assert.equal((await kinds()).at(-1), "reconcile.repo all-carried", later);
    assert.equal((await agentRuns()).length, 1, "and no second one");
    assertNothingWritten(text + later);
  });

  /** Runs a worker whose agent takes the repository out of the file, and answers or never does. */
  async function takenOutDuring(agent: "review" | "hang"): Promise<string> {
    const helper = path.join(root.dir, "helper.json");
    const [good, runner] = [await readFile(configFile, "utf8"), await readFile(helper, "utf8")];
    const without = path.join(root.dir, "without.yaml");
    await writeFile(without, good.replace(`"${SLUG}"`, '"octo-org/gadgets"'));
    const edits = JSON.stringify([agent, record, configFile, without]).slice(1);
    assert.equal((await hail("poll", "--once")).code, 0);
    try {
      await writeFile(
        helper,
        runner.replace(/"review",.*?\]/u, () => edits),
      );
      const { text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      assert.equal((await agentRuns()).length, 1, text);
      // The review finds the repository gone before it posts, and gives the job back. While the
      // repository is gone it waits (test/cli/compose/ownedJobs.test.ts).
      assert.deepEqual(
        await jobs(),
        [
          { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
          { kind: "run.internal-review", state: "queued", attempts: 0, reason: null },
        ],
        text,
      );
      // What it had noted before the agent started, and nothing of the review.
      const effects = await scratch.db.query("SELECT kind FROM effect ORDER BY kind");
      const noted = ["base-moved", "base-seen", "head-at", "size-measure"];
      assert.deepEqual(
        effects.rows,
        noted.map((kind) => ({ kind })),
      );
      assert.doesNotMatch(text, /"event":"effect\.would"/u);
      assertNothingWritten(text);

      await writeFile(helper, runner);
      await writeFile(configFile, good);
      await scratch.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
      const back = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      const ended = (await jobs()) as { reason: string }[];
      assert.equal(ended[1]?.reason, "review-changes", back.text);
      assertNothingWritten(back.text);
      return text;
    } finally {
      await writeFile(helper, runner);
      await writeFile(configFile, good);
    }
  }

  it("a repository taken out of the file during its review is left alone until it is back", async () => {
    await takenOutDuring("review");
  });

  it("an agent that works on it at that moment is ended", { timeout: 60_000 }, async () => {
    const text = await takenOutDuring("hang");
    const { pid } = (await agentRuns())[0] ?? {};
    assert.ok(typeof pid === "number");
    assert.throws(() => process.kill(pid, 0), /ESRCH/u);
    const stops = eventsOf(text).filter(({ event }) => event === "run.stopped");
    assert.deepEqual(
      stops.map(({ reason }) => reason),
      ["mode-changed"],
    );
    const runs = await scratch.db.query(
      // The newest one is of the return.
      "SELECT state, ended FROM agent_run ORDER BY started_at DESC OFFSET 1 LIMIT 1",
    );
    assert.deepEqual(runs.rows, [{ state: "killed", ended: "stopped" }]);
  });

  /** An entry of Hail's in the merge queue, on record from an earlier live run: this build starts no live worker. */
  const queued = async (): Promise<void> => {
    const enqueuedAt = "2026-01-02T00:00:00Z";
    const thread = `${SLUG}#7`;
    queueEntry = {
      ...{ id: "MQE_1", state: "QUEUED", enqueuedAt },
      enqueuer: { __typename: "Bot", login: "hail-bot", databaseId: 4000 },
    };
    await scratch.db.query(
      `INSERT INTO thread (thread_key, repo, pr, repo_id) VALUES ($1, $2, 7, '11')
       ON CONFLICT (thread_key) DO UPDATE SET repo_id = '11'`,
      [thread, SLUG],
    );
    await scratch.db.query(
      `INSERT INTO effect (thread_key, kind, key, head, state, detail)
       VALUES ($1, 'merge', $2, $2, 'confirmed', $3::jsonb)`,
      [
        thread,
        head,
        JSON.stringify({ mode: "queue", state: "requested", enqueuedAt, entryId: "MQE_1" }),
      ],
    );
    await scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at)
       VALUES ('run.merge', 'look', $1, $2::jsonb, now() + interval '5 minutes'),
              ('run.internal-review', 'review', $1, $3::jsonb, now())`,
      [
        thread,
        JSON.stringify({ headSha: head, execute: true, waitsFor: "merge-queue" }),
        JSON.stringify({ headSha: head }),
      ],
    );
  };

  it("takes Hail's own merge-queue entry out when the repository leaves the file, and does no more", async () => {
    await queued();
    // The person edits the file right after the worker read it.
    const good = await readFile(configFile, "utf8");
    let edited = false;
    const base = contextOf();
    const context = {
      ...base.context,
      files: {
        readText: async (file: string) =>
          edited && file === configFile
            ? good.replace(`"${SLUG}"`, '"octo-org/gadgets"')
            : nodeConfigFiles.readText(file),
      },
      connectDb: (...args: Parameters<typeof connectDb>) => {
        edited = true;
        return connectDb(...args);
      },
    };
    const args = ["--mode", "drain", "--capabilities", "agent"];
    const code = await runCli(
      ["worker", ...args, "--config", configFile, "--schema", scratch.schema],
      context,
    );
    const text = base.out() + base.err();
    assert.equal(code, 0, text);
    assert.equal(queueEntry, null, text);
    assert.deepEqual(
      github.seen.filter(({ write }) => write).map(({ path: at }) => at),
      ["/api/graphql"],
      text,
    );
    assert.deepEqual(github.unknown, []);
    assert.deepEqual(await agentRuns(), []);
    assert.match(text, /"event":"merge\.queue_leaving"/u);
    const ran = (await jobs()) as { kind: string; state: string; reason: string | null }[];
    assert.deepEqual(
      ran.map(({ kind, state, reason }) => `${kind} ${reason ?? state}`),
      // What is left waits for two weeks, in case the repository comes back.
      ["run.merge shadow", "run.internal-review queued", "run.merge queued"],
      text,
    );
  });

  describe("a worker that starts after the repository was given up", () => {
    const key = (): string => `${new URL(github.apiUrl).origin}#id:11`;
    const heldBy = (instance: string, until: string) =>
      scratch.db.query(
        `INSERT INTO repo_ownership (repo_id, instance_id, epoch, claimed_at, expires_at)
         VALUES ($1, $2, 1, now() - interval '2 hours', now() + $3::interval)
         ON CONFLICT (repo_id) DO UPDATE
           SET instance_id = $2, claimed_at = EXCLUDED.claimed_at, expires_at = EXCLUDED.expires_at`,
        [key(), instance, until],
      );
    const holder = async () => {
      const sql =
        "SELECT instance_id, expires_at > now() AS live FROM repo_ownership WHERE repo_id = $1";
      return (await scratch.db.query(sql, [key()])).rows[0];
    };
    /** Drains the queue with the repository written as `entry` in the file. */
    const start = async (entry: object): Promise<{ code: number; text: string }> => {
      const good = await readFile(configFile, "utf8");
      const config = JSON.parse(good) as Record<string, unknown>;
      try {
        await writeFile(configFile, JSON.stringify({ ...config, repos: entry }));
        return await hail("worker", "--mode", "drain", "--capabilities", "agent");
      } finally {
        await writeFile(configFile, good);
      }
    };
    const OFF = { [SLUG]: { mode: "off" } };
    const GONE = { "octo-org/gadgets": { mode: "shadow" } };

    for (const [how, entry] of [
      ["switched off", OFF],
      ["taken out of the file", GONE],
    ] as const) {
      it(`takes the entry out of a repository that was ${how}, and does no more`, async () => {
        await queued();
        await heldBy("hail-e2e", "-1 hour");
        const { code, text } = await start(entry);
        assert.equal(code, 0, text);
        assert.equal(queueEntry, null, text);
        const writes = github.seen.filter(({ write }) => write).map(({ path: at }) => at);
        assert.deepEqual(writes, ["/api/graphql"], text);
        assert.deepEqual(await agentRuns(), []);
        assert.match(text, /"event":"merge\.queue_leaving"/u);
        assert.doesNotMatch(text, /queue_left_behind/u);
        assert.deepEqual(await holder(), { instance_id: "hail-e2e", live: false });
      });
    }

    for (const [who, until, event] of [
      ["holds", "1 hour", "merge.queue_left_elsewhere"],
      ["held last", "-1 hour", "merge.queue_left_behind.warn"],
    ] as const) {
      it(`leaves it alone and says so once when another instance ${who} the lease`, async () => {
        await queued();
        await heldBy("hail-other", until);
        const { text } = await start(GONE);
        assert.notEqual(queueEntry, null, text);
        assert.deepEqual(
          github.seen.filter(({ write }) => write),
          [],
        );
        const said = eventsOf(text).filter(({ event: name }) =>
          String(name).startsWith("merge.queue_"),
        );
        assert.deepEqual(
          said.map(({ event: name, repo, prs }) => [name, repo, prs]),
          [[event, SLUG, "7"]],
          text,
        );
        assert.equal((await holder())?.["instance_id"], "hail-other");
        queueEntry = null;
      });
    }

    it("names the entry when no lease proves that it was this instance's, and does not start for nothing", async () => {
      await queued();
      await scratch.db.query("DELETE FROM repo_ownership WHERE repo_id = $1", [key()]);
      const { code, text } = await start(OFF);
      assert.equal(code, 1, text);
      assert.match(text, /merge\.queue_left_behind\.warn/u);
      assert.match(text, /serves no repository/u);
      queueEntry = null;
    });
  });

  it("near the end of its time limit it leaves a review in the queue, and a later worker runs it", async () => {
    const drain = async (startedMinutesAgo: number) => {
      const { context, out, err } = contextOf();
      const startedAt = new Date(Date.now() - startedMinutesAgo * 60_000);
      const argv = ["worker", "--mode", "drain", "--capabilities", "agent", "--time-limit", "24h"];
      const where = ["--config", configFile, "--schema", scratch.schema];
      const code = await runCli([...argv, ...where], { ...context, startedAt });
      return { code, text: out() + err() };
    };
    assert.equal((await hail("poll", "--once")).code, 0);
    const ending = await drain(24 * 60 - 10);
    assert.equal(ending.code, 0, ending.text);
    assert.deepEqual(await jobs(), [
      { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
      { kind: "run.internal-review", state: "queued", attempts: 0, reason: null },
    ]);
    assert.match(ending.text, /"event":"worker\.claim\.closing".*run\.internal-review/u);
    assert.deepEqual(await agentRuns(), []);
    const held = await scratch.db.query("SELECT 1 FROM job WHERE state = 'claimed'");
    assert.equal(held.rowCount, 0);

    const next = await drain(0);
    assert.equal((await agentRuns()).length, 1, next.text);
  });

  it("tells the fixer whether another round fits, and only a worker with a time limit does", async () => {
    const { config } = await loadConfig({ env: {}, files: nodeConfigFiles, path: configFile });
    const { context } = contextOf();
    const fits = async (minutesLeft: number | null): Promise<boolean | undefined> => {
      const limitMs = 24 * 60 * 60_000;
      const startedAt = new Date(Date.now() - limitMs + (minutesLeft ?? 0) * 60_000);
      const worker = await composeWorker(config, runtimeOf(context), {
        ...{ mode: "drain", capabilities: new Set(["workspace", "agent"] as const) },
        ...{ warn: context.stderr, configDir: path.dirname(configFile), schema: scratch.schema },
        ...(minutesLeft === null ? {} : { timeLimit: { startedAt, limitMs } }),
      });
      await worker.close();
      return worker.deps.agentStep.anotherFixRoundFits?.();
    };
    assert.equal(await fits(60), true);
    assert.equal(await fits(5), false);
    assert.equal(await fits(null), undefined);
  });

  describe("a private repository", () => {
    const review = async (): Promise<string> => {
      gitPassword = READER;
      try {
        assert.equal((await hail("poll", "--once")).code, 0);
        return (await hail("worker", "--mode", "drain", "--capabilities", "agent")).text;
      } finally {
        gitPassword = undefined;
      }
    };

    it("is cloned with the read-only token", async () => {
      const good = await readFile(configFile, "utf8");
      const one = '"token":"${secret:bot}"';
      const both = `${one},"read_token":"\${env:HAIL_READ_CREDENTIAL}","accept_unproven_read_token":true`;
      assert.ok(good.includes(one));
      try {
        await writeFile(
          configFile,
          good.replace(one, () => both),
        );
        const text = await review();
        assert.deepEqual([...new Set(github.gitPasswords)], [READER]);
        assert.equal((await agentRuns())[0]?.["file"], SOURCE, text);
        assertNothingWritten(text);
      } finally {
        await writeFile(configFile, good);
      }
    });

    it("is not cloned with a token that could push, and the log says why", async () => {
      const text = await review();
      assert.match(text, /"event":"credential\.withheld"/u);
      assert.deepEqual([...new Set(github.gitPasswords)], [undefined]);
      assert.deepEqual(await agentRuns(), []);
      assertNothingWritten(text);
    });
  });

  it("starts no review and no poll while few requests of the hour are left", async () => {
    assert.equal((await hail("poll", "--once")).code, 0);
    requestsLeft = 200;
    try {
      const { code, text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      assert.equal(code, 0, text);
      assert.deepEqual(await jobs(), [
        { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
        { kind: "run.internal-review", state: "queued", attempts: 0, reason: null },
      ]);
      const wait = await scratch.db.query(
        "SELECT available_at > now() + interval '20 minutes' AS long FROM job WHERE state = 'queued'",
      );
      assert.deepEqual(wait.rows, [{ long: true }]);
      assert.match(text, /"event":"forge\.budget-low\.warn"/u);
      github.seen.splice(0);
      await hail("poll", "--once");
      assert.ok(!github.seen.some(({ path: asked }) => asked.endsWith("/pulls")));
      assert.deepEqual(await agentRuns(), []);
    } finally {
      requestsLeft = undefined;
    }
  });

  it("leaves what needs a checkout in the queue while the disk is too full, and says so once", async () => {
    const good = await readFile(configFile, "utf8");
    const drain = (...more: string[]) =>
      hail("worker", "--mode", "drain", "--capabilities", "agent", ...more);
    try {
      await writeFile(configFile, good.replace('"min_free_disk":"1B"', '"min_free_disk":"8000TB"'));
      assert.equal((await hail("poll", "--once")).code, 0);
      const full = await drain();
      assert.equal(full.code, 0, full.text);
      assert.deepEqual(await jobs(), [
        { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
        { kind: "run.internal-review", state: "queued", attempts: 0, reason: null },
      ]);
      const again = await drain("--time-limit", "24h");
      assert.equal(again.code, 0, again.text);
      const blocked = eventsOf(full.text + again.text).filter(
        (line) => line["event"] === "disk.blocked",
      );
      assert.equal(blocked.length, 1);
      assert.deepEqual(await agentRuns(), []);
    } finally {
      await writeFile(configFile, good);
    }
    const { text } = await drain();
    assert.ok(eventsOf(text).some((line) => line["event"] === "disk.recovered"));
    assert.equal((await agentRuns()).length, 1, "the job was only waiting");
  });

  it("refuses a read token that is the token that writes, and claims nothing", async () => {
    const good = await readFile(configFile, "utf8");
    const one = '"token":"${secret:bot}"';
    assert.ok(good.includes(one));
    try {
      await writeFile(
        configFile,
        good.replace(one, () => `${one},"read_token":"\${secret:bot}"`),
      );
      assert.equal((await hail("poll", "--once")).code, 0);
      const before = await jobs();
      const { code, text } = await hail("worker", "--mode", "once", "--capabilities", "agent");
      assert.equal(code, 1);
      assert.match(text, /forges\.main\.auth\.read_token is the same token as auth\.token/u);
      assert.ok(!text.includes(CREDENTIAL));
      assert.deepEqual(await jobs(), before);
    } finally {
      await writeFile(configFile, good);
    }
  });

  it("hail serve queues what a signed delivery reports, once, and a worker reviews it", async () => {
    const served = await withServer(async (url) => {
      const opened = JSON.stringify({
        ...{ action: "opened", number: 7, pull_request: pull },
        ...{ repository: { full_name: SLUG }, sender: { login: "alice", id: 101 } },
      });
      // Not JSON: an answer other than 401 would mean that it was parsed.
      const forged = { signedWith: "another-invented-value" };
      assert.deepEqual(await send(url, "pull_request", "not json", forged), [401, "rejected"]);
      assert.deepEqual(await send(url, "pull_request", "not json"), [400, "rejected"]);
      const foreign = opened.replaceAll(SLUG, "octo-org/unlisted");
      assert.notEqual(foreign, opened);
      assert.deepEqual(await send(url, "pull_request", foreign, { id: "delivery-2" }), [
        200,
        "ignored",
      ]);
      const deliveries = await scratch.db.query("SELECT 1 FROM delivery");
      assert.equal(deliveries.rowCount, 0, "an event of a repository not configured leaves no row");
      assert.deepEqual(await jobs(), []);
      assert.deepEqual(await send(url, "pull_request", opened), [202, "accepted"]);
      assert.deepEqual(await send(url, "pull_request", opened), [200, "duplicate"]);
      assert.equal((await fetch(`${url}/health`)).status, 200);
    });
    assert.match(served, /"event":"server\.closed"/u);
    for (const hidden of [WEBHOOK_SECRET, "not json", "alice"]) {
      assert.ok(!served.includes(hidden), hidden);
    }
    assert.deepEqual(github.seen, [], "it asks the code host nothing");
    const { text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
    assert.deepEqual(
      await jobs(),
      [
        { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
        { kind: "run.internal-review", state: "done", attempts: 1, reason: "review-changes" },
        // What follows a poll as well: this repository has no fixer, which is said once.
        { kind: "run.fixer", state: "done", attempts: 1, reason: "no-fixer" },
        { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" },
      ],
      text,
    );
    assert.equal((await agentRuns()).length, 1);
    assertNothingWritten(text);
  });

  it("ends a labelled pull request above a size limit in exactly one notice, and starts no agent", async () => {
    const good = await readFile(configFile, "utf8");
    try {
      const small = `"limits":{"pr":{"max_changed_lines":{"max":1,"action":"stop"}}},"roles"`;
      await writeFile(configFile, good.replace('"roles"', small));
      assert.equal((await hail("poll", "--once")).code, 0);
      const { text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      const ended = [
        { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
        {
          kind: "run.internal-review",
          state: "done",
          attempts: 1,
          reason: "limit-pr-max-changed-lines",
        },
        { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" },
      ];
      assert.deepEqual(await jobs(), ended, text);
      const would = eventsOf(text).filter((line) => line["event"] === "effect.would");
      assert.equal(would.length, 1, "exactly one notice, and only logged");
      assert.deepEqual(await agentRuns(), []);
      assertNothingWritten(text);
      await hail("poll", "--once");
      const second = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      assert.deepEqual(await jobs(), ended, "a second run does nothing");
      assertNothingWritten(second.text);
    } finally {
      await writeFile(configFile, good);
    }
  });

  it("a pull request parked at a limit is told once, also when a later worker finds that the wait ran out", async () => {
    const good = await readFile(configFile, "utf8");
    try {
      const small = `"limits":{"pr":{"max_changed_lines":{"max":1,"action":"park"}}},"roles"`;
      await writeFile(configFile, good.replace('"roles"', small));
      await hail("poll", "--once");
      const { text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      const parked = await jobs();
      const reasons = parked.map((job) => (job as { reason: string }).reason);
      assert.deepEqual(reasons, ["job", "limit-pr-max-changed-lines", "shadowed"], text);
      const waits = () =>
        scratch.db.query("SELECT reason FROM thread_wait").then(({ rows }) => rows);
      assert.deepEqual(await waits(), [{ reason: "limit-pr-max-changed-lines" }]);

      const early = await hail("worker", "--mode", "drain");
      assert.deepEqual(await jobs(), parked, "a wait that still runs is left alone");
      // The wait runs out while no worker is there. The next one runs a single job and ends.
      await scratch.db.query("UPDATE thread_wait SET expires_at = now() - interval '1 day'");
      const late = await hail("worker", "--mode", "once");
      const ended = { kind: "run.notice", state: "done", attempts: 1, reason: "already" };
      assert.deepEqual(await jobs(), [...parked, ended], late.text);
      assert.deepEqual(await waits(), []);
      const all = text + early.text + late.text;
      const would = eventsOf(all).filter((line) => line["event"] === "effect.would");
      assert.equal(would.length, 1, "one notice, and only logged");
      assertNothingWritten(all);
    } finally {
      await writeFile(configFile, good);
    }
  });

  it("with the fixer on, a fix that edits the test script is refused, and nothing leaves", async () => {
    const good = await readFile(configFile, "utf8");
    try {
      const adapter = await readFile(path.join(root.dir, "helper.json"), "utf8");
      const writes = { "workspace-write": { enforcement: "sandboxed" } };
      await writeFile(
        path.join(root.dir, "mender.json"),
        JSON.stringify({
          ...(JSON.parse(adapter) as object),
          args: [[AGENT, "fix-script", record]],
          profiles: writes,
        }),
      );
      const plain = JSON.parse(good) as {
        agents: Record<string, object>;
        defaults: { roles: object };
      };
      await writeFile(
        configFile,
        JSON.stringify({
          ...plain,
          agents: {
            ...plain.agents,
            mender: { ...plain.agents["helper"], adapter: "mender.json" },
          },
          defaults: {
            ...plain.defaults,
            roles: { ...plain.defaults.roles, fix: { agents: ["mender"] } },
            fix: { enabled: true },
          },
        }),
      );
      assert.equal((await hail("poll", "--once")).code, 0);
      const { text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
      const all = (await jobs()) as { kind: string; reason: string }[];
      assert.ok(
        all.some((job) => job.kind === "run.fixer" && job.reason === "push-refused"),
        text,
      );
      assert.match(text, /harness-changed/u);
      assert.deepEqual(
        (await agentRuns()).map((run) => run["mode"]),
        ["review", "fix-script"],
        "the refused fix is not tried again",
      );
      assertNothingWritten(text);
      assert.deepEqual(await readdir(path.join(root.dir, "work", "jobs")), [".hail-root"]);
    } finally {
      await writeFile(configFile, good);
    }
  });

  /** Lets the agent pass the change, and polls. */
  const withPassingReview = async (run: () => Promise<void>): Promise<void> => {
    const adapter = path.join(root.dir, "helper.json");
    const reviewing = await readFile(adapter, "utf8");
    try {
      await writeFile(adapter, reviewing.replace('"review"', '"pass"'));
      assert.equal((await hail("poll", "--once")).code, 0);
      await run();
    } finally {
      await writeFile(adapter, reviewing);
    }
  };
  /** Runs all that is due on a worker with a workspace. */
  const drainAgent = async (): Promise<string> =>
    (await hail("worker", "--mode", "drain", "--capabilities", "agent")).text;
  const reviewed = [
    { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
    { kind: "run.internal-review", state: "done", attempts: 1, reason: "review-pass" },
  ];
  // The merge executor asks the gate again and, in shadow mode, only says what it would merge.
  const merged = { kind: "run.merge", state: "done", attempts: 1, reason: "merge-shadowed" };
  /** Queues the gate's first job again, as if nothing had followed from it. */
  const gateAgain = async (): Promise<void> => {
    await scratch.db.query(
      `DELETE FROM job WHERE kind IN ('run.notice', 'run.scan') OR (kind = 'run.merge'
         AND id <> (SELECT min(id) FROM job WHERE kind = 'run.merge'))`,
    );
    await scratch.db.query("TRUNCATE effect");
    await scratch.db.query(
      `UPDATE job SET state = 'queued', attempts = 0, outcome = NULL, available_at = now()
       WHERE kind = 'run.merge'`,
    );
  };
  const scansIn = (text: string) =>
    eventsOf(text)
      .filter((line) => line["event"] === "gate.scan")
      .map((line) => line["outcome"]);

  const pending = {
    kind: "run.merge",
    state: "done",
    attempts: 1,
    reason: "secrets-clean-pending",
  };
  const overdue = { kind: "run.merge", state: "queued", attempts: 0, reason: null };

  it("a review that passes reaches the gate, which waits for one scan and then passes", async () => {
    await withPassingReview(async () => {
      const first = await drainAgent();
      const scanned = { kind: "run.scan", state: "done", attempts: 1, reason: "scanned" };
      const passed = { kind: "run.merge", state: "done", attempts: 1, reason: "gate-pass" };
      assert.deepEqual(
        await jobs(),
        [...reviewed, pending, overdue, scanned, passed, merged],
        first,
      );
      const merges = eventsOf(first).filter((line) => line["op"] === "prs.merge");
      assert.deepEqual(
        merges.map((line) => line["event"]),
        ["effect.would"],
      );
      // No audit command is configured: that is said, and is not called clean.
      assert.deepEqual(scansIn(first), [
        "pending",
        "not-scanned",
        "pending",
        "clean",
        "not-scanned",
        "clean",
      ]);
      assert.equal(eventsOf(first).filter((line) => line["event"] === "scan.done").length, 1);
      const stored = await scratch.db.query(
        "SELECT kind, head_sha, outcome FROM scan_result ORDER BY kind",
      );
      assert.deepEqual(stored.rows, [
        { kind: "base-changes", head_sha: head, outcome: "clean" },
        { kind: "secrets", head_sha: head, outcome: "clean" },
      ]);
      const held = await scratch.db.query(
        "SELECT DISTINCT kind FROM resource WHERE state <> 'released' ORDER BY kind",
      );
      assert.deepEqual(held.rows, [{ kind: "cache" }, { kind: "transcript" }]);
      assert.deepEqual(await readdir(path.join(root.dir, "work", "jobs")), [".hail-root"]);
      assertNothingWritten(first);

      // A worker without a workspace judges the same head by the stored result.
      await gateAgain();
      const { text } = await hail("worker", "--mode", "drain");
      assert.deepEqual(scansIn(text), ["clean", "not-scanned", "clean"]);
      assert.equal(
        (await jobs()).filter((job) => JSON.stringify(job).includes("run.scan")).length,
        0,
      );
    });
  });

  it("the operator's stop holds a ready merge with one notice, and lifting it lets the merge go", async () => {
    await withPassingReview(async () => {
      const change = async (word: string): Promise<void> => {
        const argv = ["kill-switch", word, "--by", "operator", "--schema", scratch.schema];
        assert.equal(await runCli(argv, contextOf().context), 0);
      };
      const stopped = { kind: "run.merge", state: "done", attempts: 1, reason: "kill-switch" };
      const notice = { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" };
      const count = async (wanted: object): Promise<number> =>
        (await jobs()).filter((job) => JSON.stringify(job) === JSON.stringify(wanted)).length;
      await change("on");
      try {
        const text = await drainAgent();
        assert.deepEqual([await count(stopped), await count(notice)], [1, 1], text);
        assert.equal(await count(merged), 0, text);
        assert.ok(!eventsOf(text).some((line) => line["op"] === "prs.merge"), text);
        assertNothingWritten(text);
      } finally {
        await change("off");
      }
      const { text } = await hail("worker", "--mode", "drain");
      assert.deepEqual([await count(stopped), await count(notice)], [1, 1], "no second notice");
      assert.equal(await count(merged), 1, text);
      assertNothingWritten(text);
    });
  });

  it("a gate parked at a check goes on at its hourly look, although no event about the check arrives", async () => {
    await withPassingReview(async () => {
      const green = { status: build["status"], conclusion: build["conclusion"] };
      const good = await readFile(configFile, "utf8");
      try {
        // Longer than the hour of the look, so that it is the look and not the limit that wakes the gate.
        const patient = good.replace('"required":[', '"wait_timeout":"6h","required":[');
        assert.notEqual(patient, good);
        await writeFile(configFile, patient);
        Object.assign(build, { status: "in_progress", conclusion: null });
        const first = await drainAgent();
        const waits = async () =>
          (
            await scratch.db.query(
              `SELECT reason, round(extract(epoch FROM expires_at - now()) / 60)::int AS minutes
               FROM thread_wait WHERE reason LIKE 'checks-%'`,
            )
          ).rows;
        assert.deepEqual(await waits(), [{ reason: "checks-pending", minutes: 60 }], first);
        const parked = await jobs();
        assert.ok(!JSON.stringify(parked).includes("gate-pass"));

        // The check passes, and nobody tells Hail.
        Object.assign(build, green);
        const early = await hail("worker", "--mode", "drain");
        assert.deepEqual(await jobs(), parked, "the look is not due yet");
        await scratch.db.query("UPDATE thread_wait SET expires_at = now() - interval '1 second'");
        const { text } = await hail("worker", "--mode", "drain");
        const passed = { kind: "run.merge", state: "done", attempts: 1, reason: "gate-pass" };
        assert.deepEqual(await jobs(), [...parked, passed, merged], text);
        assert.deepEqual(await waits(), []);
        assertNothingWritten(first + early.text + text);
      } finally {
        Object.assign(build, green);
        await writeFile(configFile, good);
      }
    });
  });

  it("a worker without a workspace leaves the scan to one that has it, or ends in one notice", async () => {
    await withPassingReview(async () => {
      await drainAgent();
      await scratch.db.query("TRUNCATE scan_result");
      await gateAgain();
      const first = await hail("worker", "--mode", "drain");
      const waiting = { kind: "run.scan", state: "queued", attempts: 0, reason: null };
      assert.deepEqual(await jobs(), [...reviewed, pending, overdue, waiting], first.text);
      assert.deepEqual(scansIn(first.text), ["pending", "not-scanned", "pending"]);
      assertNothingWritten(first.text);

      // Move the start of the wait past any limit and look again.
      await scratch.db.query(
        `UPDATE effect SET detail = '{"since":"2026-01-01T00:00:00.000Z"}' WHERE kind = 'scan-wait'`,
      );
      await scratch.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
      const { text } = await hail("worker", "--mode", "drain");
      assert.deepEqual(
        await jobs(),
        [
          ...[...reviewed, pending],
          { ...pending, reason: "secrets-clean-pending-expired" },
          waiting,
          { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" },
        ],
        text,
      );
      const would = eventsOf(text).filter((line) => line["event"] === "effect.would");
      assert.equal(would.length, 1, "exactly one notice, and only logged");
      assertNothingWritten(text);

      // The scan uses up its attempts, first after that notice and then before any.
      const useUp = async (): Promise<string> => {
        await scratch.db.query("UPDATE job SET attempts = 6 WHERE kind = 'run.scan'");
        return drainAgent();
      };
      const failed = { ...pending, reason: "secrets-clean-failed" };
      const usedUp = {
        kind: "run.scan",
        state: "failed",
        attempts: 6,
        reason: "attempts-exhausted",
      };
      const notices = (output: string) =>
        eventsOf(output).filter((line) => line["event"] === "effect.would").length;
      const after = await useUp();
      const told = (await jobs()).filter((job) => !JSON.stringify(job).includes("run.notice"));
      assert.deepEqual(told.slice(-2), [usedUp, failed], after);
      assert.equal(notices(after), 0, "it was told already");
      await gateAgain();
      await hail("worker", "--mode", "drain");
      const before = await useUp();
      const notice = { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" };
      assert.deepEqual((await jobs()).slice(-3), [usedUp, failed, notice], before);
      assert.equal(notices(before), 1);
      assertNothingWritten(before);

      // A worker with a workspace that starts late still scans, and the gate goes on.
      await gateAgain();
      await hail("worker", "--mode", "drain");
      const late = await drainAgent();
      assert.deepEqual(scansIn(late).slice(0, 3), ["clean", "not-scanned", "clean"]);
    });
  });

  describe("with an external reviewer", () => {
    // As a user configures a hosted service that is asked by comment.
    const REVIEWER = {
      type: "comment-pattern",
      accounts: [{ id: "9001", login: "review-helper" }],
      summon_comment: "@review-helper review {head}",
      approve_pattern: "^No issues found",
      changes_pattern: "^Found [0-9]+ issues?",
      commit_pattern: "^Reviewed commit:\\s*([0-9a-f]{7,40})",
      silence: "30m",
    };
    const HELPER = { __typename: "Bot", login: "review-helper", databaseId: 9001 };
    /** Another live bot on the same pull request. It asks the reviewer; Hail in shadow mode does not. */
    const OTHER_BOT = { __typename: "Bot", login: "other-bot", databaseId: 8001 };
    /** Somebody comments on the pull request, on the code host's clock (whole seconds). */
    const says = (author: CommentNode["author"], body: string): void => {
      const now = new Date().toISOString().replace(/\.\d+Z$/u, "Z");
      comments.push({
        ...{ databaseId: 501 + comments.length, body, createdAt: now, updatedAt: now, author },
        ...{ lastEditedAt: null, isMinimized: false, editor: null },
      });
      pull["updated_at"] = now;
    };
    const asked = (): void => says(OTHER_BOT, `@review-helper review ${head}`);
    const approval = (commit: string): string => `No issues found.\n\nReviewed commit: ${commit}`;
    /** How each step of the loop ended, oldest first, without the events that started one. */
    const steps = async (): Promise<string[]> =>
      ((await jobs()) as { kind: string; reason: string | null }[])
        .filter(({ kind, reason }) => kind.startsWith("run.") && reason !== null)
        .map(({ reason }) => String(reason));
    /** The row an operator compares with what really happened: at most one, about the head. */
    const decided = async (): Promise<unknown> => {
      const { rows } = await scratch.db.query(
        `SELECT head_sha, outcome, detail->'external' AS external, detail->'notice'->>'reason' AS notice
         FROM shadow_decision`,
      );
      assert.ok(rows.length <= 1);
      const [row] = rows;
      if (row === undefined) return null;
      assert.equal(row["head_sha"], head);
      const { outcome, external, notice } = row;
      return { outcome, external, notice };
    };
    const wouldMerge = () => ({
      outcome: "would-merge",
      external: { source: "second-opinion", commit: head, verdict: "approved" },
      notice: null,
    });
    /** From an approval on: the gate asks for a scan, passes, and only says what it would merge. */
    const toTheMerge = ["secrets-clean-pending", "scanned", "gate-pass", "merge-shadowed"];
    /** What Hail would have sent, by operation. */
    const wouldDo = (text: string): unknown[] =>
      eventsOf(text)
        .filter((line) => line["event"] === "effect.would")
        .map((line) => line["op"]);
    /**
     * Configures the reviewer and lets the internal review pass; both are undone afterwards.
     * `given` is what is on the pull request before Hail sees it for the first time.
     */
    const withReviewer = async (
      run: () => Promise<void>,
      given: () => void = () => undefined,
    ): Promise<void> => {
      const good = await readFile(configFile, "utf8");
      const updated = pull["updated_at"];
      const plain = JSON.parse(good) as { defaults: object };
      const defaults = {
        ...plain.defaults,
        external_review: { reviewers: ["second-opinion"] },
      };
      try {
        const reviewers = { "second-opinion": REVIEWER };
        await writeFile(configFile, JSON.stringify({ ...plain, reviewers, defaults }));
        given();
        await withPassingReview(run);
      } finally {
        comments.splice(0);
        pull["updated_at"] = updated;
        await writeFile(configFile, good);
      }
    };
    const wouldPost = (text: string): string[] =>
      eventsOf(text)
        .filter((line) => line["event"] === "effect.would")
        .map((line) => String((line["detail"] as { body?: unknown } | undefined)?.body));
    /** The limit of every wait passes and no worker runs. */
    const dayPasses = async (): Promise<void> => {
      await scratch.db.query(
        `UPDATE effect SET detail = detail || '{"at":"2026-01-01T00:00:00.000Z"}'
         WHERE kind IN ('external-summon', 'head-seen')`,
      );
      await scratch.db.query("UPDATE thread_wait SET expires_at = now() - interval '1 day'");
    };
    const external = { kind: "run.external-review", state: "done", attempts: 1 };

    it("a reviewer that never answers ends in one notice, by workers that start after the wait ran out", async () => {
      await withReviewer(async () => {
        let text = await drainAgent();
        assert.deepEqual(await jobs(), [...reviewed, { ...external, reason: "external-waiting" }]);
        const reasons = async (): Promise<string[]> =>
          ((await jobs()) as { reason: string }[]).map((job) => job.reason);
        for (let start = 0; start < 5 && !(await reasons()).includes("shadowed"); start += 1) {
          // A day passes and no worker runs. Then one starts, does what is due and ends.
          await dayPasses();
          text += await drainAgent();
        }
        const ended = await reasons();
        assert.equal(ended.at(-1), "shadowed", text);
        assert.equal(ended.filter((reason) => reason === "shadowed").length, 1);
        assert.ok(!ended.includes("external-approved") && !ended.includes("gate-pass"));
        const notices = wouldPost(text).filter((body) => body.includes("external review"));
        assert.equal(notices.length, 1, notices.join("\n---\n"));
        const verdicts = await scratch.db.query("SELECT source FROM verdict");
        assert.deepEqual(verdicts.rows, [{ source: "internal" }], "no verdict of the reviewer");
        assertNothingWritten(text);
      });
    });

    // Hail in shadow mode asks nobody, so every answer below was asked for by the other bot.
    it("goes from the internal review to merge-shadowed with an answer the other bot got before Hail looked", async () => {
      await withReviewer(
        async () => {
          const text = await drainAgent();
          const ended = await steps();
          assert.deepEqual(ended, ["review-pass", "external-approved", ...toTheMerge], text);
          // Hail's own review and the merge. It asked nobody, and would not have had to.
          assert.deepEqual(wouldDo(text), ["comments.post", "prs.merge"]);
          assert.match(text, /Hail did not ask second-opinion about commit [0-9a-f]{12}/u);
          assert.deepEqual(await decided(), wouldMerge());
          assertNothingWritten(text);
        },
        () => {
          asked();
          says(HELPER, approval(head));
        },
      );
    });

    it("findings of the reviewer keep the pull request from the merge, and the reason names the reviewer", async () => {
      await withReviewer(
        async () => {
          const text = await drainAgent();
          assert.deepEqual(
            await steps(),
            ["review-pass", "external-changes", "no-fixer", "shadowed"],
            text,
          );
          assert.deepEqual(wouldDo(text), ["comments.post", "comments.post"]);
          assert.match(wouldPost(text)[1] ?? "", /Changes were asked for by: second-opinion\./u);
          assert.deepEqual(await decided(), {
            ...{ outcome: "would-not-merge", external: null, notice: "no-fixer" },
          });
          assertNothingWritten(text);
        },
        () => {
          asked();
          says(HELPER, `Found 1 issue: the size is wrong.\n\nReviewed commit: ${head}`);
        },
      );
    });

    it("does not count an answer for an older commit, from another account, or a refusal", async () => {
      await withReviewer(
        async () => {
          const text = await drainAgent();
          assert.deepEqual(await steps(), ["review-pass", "external-waiting"], text);
          const verdicts = await scratch.db.query("SELECT source FROM verdict");
          assert.deepEqual(verdicts.rows, [{ source: "internal" }]);
          const spent = await scratch.db.query("SELECT step FROM step_budget");
          assert.deepEqual(spent.rows, [{ step: "review-run" }], "no external round is used up");
          assert.match(text, /would have asked second-opinion about commit [0-9a-f]{12}/u);
          assert.equal(await decided(), null, "nothing is decided while it waits");
          assertNothingWritten(text);
        },
        () => {
          asked();
          says(HELPER, approval("e".repeat(40)));
          says(OTHER_BOT, approval(head));
          says(HELPER, "Usage limit reached.");
        },
      );
    });

    /** The minutes until the look a comment has queued, and then that look is due. Null: none is queued. */
    const lookIsDue = async (): Promise<number | null> => {
      const { rows } = await scratch.db.query(
        `SELECT round(extract(epoch FROM available_at - now()) / 60)::int AS minutes
         FROM job WHERE state = 'queued' AND kind = 'run.external-review'`,
      );
      assert.ok(rows.length <= 1, "one look, however many comments");
      await scratch.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
      const minutes = rows[0]?.["minutes"];
      return typeof minutes === "number" ? minutes : null;
    };
    const waiting = ["review-pass", "external-waiting"];

    it("takes an answer that comes as a comment while Hail waits, woken by the webhook", async () => {
      await withReviewer(async () => {
        let text = await drainAgent();
        // The other bot asks. Its comment wakes Hail as well, which finds no answer and waits on.
        asked();
        await deliverComment();
        text += await drainAgent();
        assert.deepEqual(await steps(), waiting, "not at once");
        assert.equal(await lookIsDue(), 2);
        text += await drainAgent();
        assert.deepEqual(await steps(), [...waiting, "external-waiting"], text);

        says(HELPER, approval(head));
        await deliverComment();
        text += await drainAgent();
        assert.equal(await lookIsDue(), 2);
        text += await drainAgent();
        assert.deepEqual(
          await steps(),
          [...waiting, "external-waiting", "external-approved", ...toTheMerge],
          text,
        );
        assert.deepEqual(await decided(), wouldMerge());
        assertNothingWritten(text);
      });
    });

    it("takes an answer that comes as a comment while Hail waits, found by polling", async () => {
      await withReviewer(async () => {
        let text = await drainAgent();
        asked();
        says(HELPER, approval(head));
        text += await drainAgent();
        assert.deepEqual(await steps(), waiting, "nobody told Hail yet");
        assert.equal(await lookIsDue(), null);

        assert.equal((await hail("poll", "--once")).code, 0);
        text += await drainAgent();
        assert.equal(await lookIsDue(), 2);
        text += await drainAgent();
        assert.deepEqual(await steps(), [...waiting, "external-approved", ...toTheMerge], text);
        assert.deepEqual(await decided(), wouldMerge());
        assertNothingWritten(text);
      });
    });

    it("an answer after the notice about the missing one still leads to merge-shadowed", async () => {
      await withReviewer(async () => {
        let text = await drainAgent();
        assert.deepEqual(await steps(), ["review-pass", "external-waiting"], text);
        await dayPasses();
        text += await drainAgent();
        assert.equal((await steps()).at(-1), "shadowed", text);
        assert.deepEqual(await decided(), {
          ...{ outcome: "would-not-merge", external: null, notice: "external-pending-expired" },
        });
        asked();
        says(HELPER, approval(head));
        await dayPasses();
        text += await drainAgent();
        assert.deepEqual(
          await steps(),
          [
            ...["review-pass", "external-waiting", "external-pending-expired", "shadowed"],
            ...["external-approved", ...toTheMerge],
          ],
          text,
        );
        assert.deepEqual(await decided(), wouldMerge());
        assertNothingWritten(text);
      });
    });
  });
});
