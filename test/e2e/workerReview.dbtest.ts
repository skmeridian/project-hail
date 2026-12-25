// What an operator gets from `hail poll --once` and `hail worker`: the real
// commands with their real defaults, against Postgres, a code host answering
// over HTTP, real git behind it, and a script as the agent. The repository is
// in shadow mode, so nothing may be written to the code host.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { exhaustedNotice } from "../../src/cli/compose/exhaustedNotice.js";
import { systemClock } from "../../src/cli/compose/runtime.js";
import { runCli } from "../../src/cli/run.js";
import { nodeConfigFiles } from "../../src/config/nodeFiles.js";
import { connectDb } from "../../src/core/db.js";
import { PgJobStore } from "../../src/core/queue.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { readMigrations } from "../../src/core/migrate.js";
import { executeJob } from "../../src/pipeline/handlers/gate.js";
import { testContext } from "../cli/support.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { pullJson } from "../forge/github/restFixtures.js";
import { makeOrigin, makeTempRoot } from "../workspace/support/harness.js";
import type { TempRoot } from "../workspace/support/harness.js";
import { startFakeGitHub } from "./support/fakeGitHub.js";
import type { FakeGitHub } from "./support/fakeGitHub.js";

const AGENT = fileURLToPath(new URL("../cli/compose/fixtures/fakeAgent.mjs", import.meta.url));
const SLUG = "octo-org/widgets";
const BRANCH = "feature/widget";
const SOURCE = "const widget = 1;\nconst size = 2;\n";
const CREDENTIAL = "invented-bot-credential-value";
const PAGE = { hasNextPage: false, endCursor: null };

describe("hail worker with an agent, in shadow mode", () => {
  let root: TempRoot;
  let github: FakeGitHub;
  let scratch: TestDb;
  let head: string;
  let record: string;
  let configFile: string;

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
    const pull = pullJson({
      user: { login: "alice", id: 101, type: "User" },
      head: { ref: BRANCH, sha: head, repo },
      base: { ref: "main", sha: base, repo },
      labels: [{ name: "hail" }],
      changed_files: 1,
      additions: 2,
      deletions: 0,
    });
    const build = {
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
      rest: (requested, accept) =>
        ({
          [`/repos/${SLUG}`]: { id: 11, full_name: SLUG, default_branch: "main" },
          [`/repos/${SLUG}/pulls`]: [pull],
          [`/repos/${SLUG}/pulls/7`]: accept.includes("diff") ? diff : pull,
          [`/repos/${SLUG}/pulls/7/files`]: [{ ...file, changes: 2, patch }],
          [`/repos/${SLUG}/pulls/7/reviews`]: [],
          [`/repos/${SLUG}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { sha: base } },
          [`/repos/${SLUG}/commits/${head}/check-runs`]: { total_count: 1, check_runs: [build] },
          [`/repos/${SLUG}/commits/${head}/statuses`]: [],
          [`/repos/${SLUG}/actions/runs`]: { total_count: 0, workflow_runs: [] },
        })[requested],
      graphql: (query) => ({
        repository: {
          pullRequest: {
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
            comments: { pageInfo: PAGE, nodes: [] },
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
      }),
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
        secrets: { bot: "env:HAIL_BOT_CREDENTIAL" },
        routing: { instance_id: "hail-e2e" },
        forges: {
          main: {
            kind: "github",
            base_url: github.apiUrl,
            auth: { type: "token", token: "${secret:bot}" },
            bot_id: "4000",
            webhook: { enabled: false },
            polling: { enabled: true },
          },
        },
        // The adapter is a path relative to this file, not to the working directory.
        agents: { helper: { type: "cli", adapter: "helper.json", auth: { mode: "api-key" } } },
        workspace: { ...workspace, accept_detection_only: true },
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
      "TRUNCATE job, delivery, processed_event, poll_cursor, verdict, step_budget, effect, thread_wait, thread CASCADE",
    );
    await writeFile(record, "");
    github.seen.splice(0);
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
    assert.ok(!text.includes(CREDENTIAL));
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
    const held = await scratch.db.query("SELECT kind FROM resource WHERE state <> 'released'");
    // Only the object cache outlives the job: measuring and the review shared it, and it has an expiry.
    assert.deepEqual(held.rows, [{ kind: "cache" }]);
    assert.deepEqual(await readdir(path.join(root.dir, "work", "jobs")), []);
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
      assert.deepEqual(await readdir(path.join(root.dir, "work", "jobs")), []);
    } finally {
      await writeFile(configFile, good);
    }
  });

  it("a review that passes reaches the gate, whose wait for the scans ends in one notice", async () => {
    const adapter = path.join(root.dir, "helper.json");
    const reviewing = await readFile(adapter, "utf8");
    try {
      await writeFile(adapter, reviewing.replace('"review"', '"pass"'));
      assert.equal((await hail("poll", "--once")).code, 0);
      const first = (await hail("worker", "--mode", "drain", "--capabilities", "agent")).text;
      const asked = [
        { kind: "pr.opened", state: "done", attempts: 1, reason: "job" },
        { kind: "run.internal-review", state: "done", attempts: 1, reason: "review-pass" },
        { kind: "run.merge", state: "done", attempts: 1, reason: "secrets-clean-unreadable" },
      ];
      const again = { kind: "run.merge", state: "queued", attempts: 0, reason: null };
      assert.deepEqual(await jobs(), [...asked, again], first);
      assertNothingWritten(first);

      // Nobody answers for the scans: move the start of the wait past any limit and look again.
      await scratch.db.query(
        `UPDATE effect SET detail = '{"since":"2026-01-01T00:00:00.000Z"}' WHERE kind = 'gate-wait'`,
      );
      await scratch.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
      const { text } = await hail("worker", "--mode", "drain");
      assert.deepEqual(
        await jobs(),
        [
          ...asked,
          { ...again, state: "done", attempts: 1, reason: "secrets-clean-unreadable-expired" },
          { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" },
        ],
        text,
      );
      const would = eventsOf(text).filter((line) => line["event"] === "effect.would");
      assert.equal(would.length, 1, "exactly one notice, and only logged");
      assert.match(JSON.stringify(would), /\(1 more: vulns-within-policy-unreadable\)/u);
      assertNothingWritten(text);

      // The job a passing gate queues is the merge executor's. It asks the gate again and is stopped by it.
      const queue = new PgJobStore(scratch.db, {
        fence: unfenced("no worker runs now"),
        onExhausted: exhaustedNotice,
      });
      const { jobId } = await queue.enqueue(executeJob(`${SLUG}#7`, head));
      const merge = await hail("worker", "--mode", "once");
      const { rows } = await scratch.db.query("SELECT state FROM job WHERE id = $1", [jobId]);
      assert.deepEqual(rows, [{ state: "done" }], merge.text);
      const blocked = eventsOf(merge.text).filter((line) => line["event"] === "gate.blocked");
      assert.deepEqual(
        blocked.map((line) => [line["at"], line["reason"], line["head"]]),
        [["merge", "secrets-clean-unreadable", head]],
        "only the executor says `at: merge`",
      );
      assertNothingWritten(merge.text);
    } finally {
      await writeFile(adapter, reviewing);
    }
  });
});
