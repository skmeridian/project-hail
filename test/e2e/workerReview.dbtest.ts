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
    head = await origin.commit(BRANCH, { "src/widget.ts": "const widget = 1;\n" }, "add a widget");
    const repo = { full_name: SLUG };
    const pull = pullJson({
      user: { login: "alice", id: 101, type: "User" },
      head: { ref: BRANCH, sha: head, repo },
      base: { ref: "main", sha: base, repo },
      labels: [{ name: "hail" }],
    });
    const file = { filename: "src/widget.ts", status: "added", additions: 1, deletions: 0 };
    const patch = "@@ -0,0 +1 @@\n+const widget = 1;";
    const diff = `diff --git a/src/widget.ts b/src/widget.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/widget.ts\n${patch}\n`;
    github = await startFakeGitHub({
      gitDir: origin.url,
      rest: (requested, accept) =>
        ({
          [`/repos/${SLUG}`]: { id: 11, full_name: SLUG, default_branch: "main" },
          [`/repos/${SLUG}/pulls`]: [pull],
          [`/repos/${SLUG}/pulls/7`]: accept.includes("diff") ? diff : pull,
          [`/repos/${SLUG}/pulls/7/files`]: [{ ...file, changes: 1, patch }],
          [`/repos/${SLUG}/pulls/7/reviews`]: [],
        })[requested],
      graphql: (query) => ({
        repository: {
          pullRequest: { reviewThreads: { pageInfo: PAGE, nodes: [] } },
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
          consent: { mode: "label", label: "hail" },
        },
        repos: { [SLUG]: { mode: "shadow" } },
      }),
    );
  });
  beforeEach(async () => {
    await scratch.db.query(
      "TRUNCATE job, delivery, processed_event, poll_cursor, thread, verdict, step_budget, effect CASCADE",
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
  const drainWithGovernor = async (): Promise<string> => {
    const { context, out, err } = contextOf();
    const { config } = await loadConfig({
      env: context.env,
      files: context.files,
      path: configFile,
    });
    const worker = await composeWorker(config, runtimeOf(context), {
      mode: "drain",
      capabilities: new Set(["workspace", "agent"]),
      schema: scratch.schema,
      configDir: root.dir,
      warn: () => undefined,
      loopGovernor: () => Promise.resolve({ action: "continue" }),
    });
    await worker.run();
    return out() + err();
  };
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

  it("today a labelled pull request ends in one failure notice, and no agent runs", async () => {
    // What a deployment does until the loop governor is composed. When that lands this test changes.
    assert.equal((await hail("poll", "--once")).code, 0);
    const { code, text } = await hail("worker", "--mode", "drain", "--capabilities", "agent");
    assert.deepEqual(await jobs(), [
      { kind: "pr.opened", state: "failed", attempts: 1, reason: "handler-error" },
      { kind: "run.notice", state: "done", attempts: 1, reason: "shadowed" },
    ]);
    assert.equal(code, 1, "a scheduler must see that the job failed");
    assert.match(text, /no loop governor is composed/u);
    const would = eventsOf(text).filter((line) => line["event"] === "effect.would");
    assert.equal(would.length, 1, "exactly one notice, and only logged");
    assert.deepEqual(await agentRuns(), []);
    assertNothingWritten(text);
  });

  it("refuses to start when an agent cannot be run, naming the agent", async () => {
    const good = await readFile(configFile, "utf8");
    try {
      await writeFile(configFile, good.replace("helper.json", "missing.json"));
      const agent = await hail("worker", "--mode", "once", "--capabilities", "agent");
      assert.equal(agent.code, 1);
      assert.match(agent.text, /worker cannot start: .*helper.*could not be read/u);
      const short = await hail("worker", "--mode", "once");
      assert.equal(short.code, 0, "a worker without agent jobs reads no adapter file");
    } finally {
      await writeFile(configFile, good);
    }
  });

  it("with a governor that lets the round start, a review runs once and posts nothing", async () => {
    // The one replaced part besides the outside world, until the real governor is composed.
    assert.equal((await hail("poll", "--once")).code, 0);
    const text = await drainWithGovernor();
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
    assert.equal(runs[0]?.["file"], "const widget = 1;\n", "the agent saw the real head");
    assert.ok(!JSON.stringify(runs[0]).includes(CREDENTIAL));
    const verdicts = await scratch.db.query("SELECT head_sha, verdict, shadow FROM verdict");
    assert.deepEqual(verdicts.rows, [{ head_sha: head, verdict: "changes", shadow: true }]);
    const held = await scratch.db.query("SELECT kind FROM resource WHERE state <> 'released'");
    assert.deepEqual(held.rows, []);
    assert.deepEqual(await readdir(path.join(root.dir, "work", "jobs")), []);
    assertNothingWritten(text);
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
      const text = await drainWithGovernor();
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
});
