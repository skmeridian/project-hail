import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { runtimeOf } from "../../src/cli/commands/worker.js";
import { composeBase } from "../../src/cli/compose/base.js";
import { systemClock } from "../../src/cli/compose/runtime.js";
import { dueTasksOf, scheduleOf } from "../../src/cli/compose/scheduled.js";
import { runCli } from "../../src/cli/run.js";
import { loadConfig } from "../../src/config/load.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import { runDueTasks } from "../../src/core/tickSchedule.js";
import type { FetchFn } from "../../src/forge/transport.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { MemoryLogger } from "../fakes/logger.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { pullJson } from "../forge/github/restFixtures.js";
import { testContext } from "../cli/support.js";

// `hail poll --once` as a command: the real GitHub adapter over an in-memory
// network, the real queue and cursor store. The forge is polled only: it has
// no webhook secret at all.

const CONFIG = `
version: 1
secrets:
  bot: env:HAIL_BOT_CREDENTIAL
forges:
  main:
    kind: github
    auth: { type: token, token: "\${secret:bot}" }
    bot_id: "4000"
    webhook: { enabled: false }
    polling: { enabled: true }
default_forge: main
agents:
  helper: { type: cli, adapter: example-cli, auth: { mode: subscription } }
defaults:
  trust: { maintainers: [{ id: "101", login: alice }] }
  roles: { review: { agents: [helper] }, fix: { agents: [helper] } }
repos:
  octo-org/widgets: { mode: shadow }
`;
const CREDENTIAL = "invented-bot-credential-value";

const PAGE = { hasNextPage: false, endCursor: null };
const LABELED_BY_ALICE = {
  createdAt: "2026-01-03T00:00:00Z",
  actor: { __typename: "User", login: "alice", databaseId: 101 },
  label: { name: "ready" },
};
/** The GraphQL reads polling makes: the review threads, the comments, and who added a label. */
const graphql = (query: string): unknown =>
  query.includes("reviewThreads")
    ? { repository: { pullRequest: { reviewThreads: { pageInfo: PAGE, nodes: [] } } } }
    : {
        repository: {
          issueOrPullRequest: {
            comments: { pageInfo: PAGE, nodes: [] },
            labels: { pageInfo: PAGE, nodes: [{ name: "ready" }] },
            timelineItems: { pageInfo: PAGE, nodes: [LABELED_BY_ALICE] },
          },
        },
      };

describe("hail poll --once, end to end", () => {
  let scratch: TestDb;
  let pulls: unknown[] = [];
  let status = 200;
  /** Seconds the code host asks to stay away for; null: it does not say. */
  let retryAfter: string | null = null;
  const requests: { line: string; read: boolean }[] = [];
  const fetch: FetchFn = (url, init) => {
    const { pathname } = new URL(url);
    const query = pathname === "/graphql" ? String(init.body) : "";
    // A GraphQL read is a POST; only a mutation writes.
    const read = init.method === "GET" || (query !== "" && !query.includes("mutation"));
    requests.push({ line: `${init.method} ${pathname}`, read });
    const listing = url.includes("/repos/octo-org/widgets/pulls?");
    const id = { "/repos/octo-org/widgets": 11, "/repos/octo-org/gadgets": 12 }[pathname];
    const repository = { id, full_name: pathname.slice("/repos/".length) };
    const rest = id !== undefined ? repository : listing ? pulls : [];
    const answer = query === "" ? rest : { data: graphql(query) };
    return Promise.resolve({
      status,
      headers: {
        forEach: (callback) => {
          callback("application/json", "content-type");
          if (retryAfter !== null) callback(retryAfter, "retry-after");
        },
      },
      text: () => Promise.resolve(JSON.stringify(answer)),
    });
  };

  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  const contextOf = (yaml = CONFIG) =>
    testContext({
      env: { HAIL_BOT_CREDENTIAL: CREDENTIAL, HAIL_DATABASE_URL: testDatabaseUrl() },
      files: new FakeConfigFiles({ "hail.yaml": yaml }),
      clock: systemClock,
      connectDb,
      readMigrations: () => readMigrations(),
      fetch,
    });
  const poll = async (): Promise<{ code: number; text: string }> => {
    const { context, out, err } = contextOf();
    const code = await runCli(
      ["poll", "--once", "--config", "hail.yaml", "--schema", scratch.schema],
      context,
    );
    return { code, text: out() + err() };
  };
  const queued = async (): Promise<unknown[]> =>
    (await scratch.db.query("SELECT kind, thread_key, state FROM job ORDER BY id")).rows;

  it("a process sends nothing after another one was refused, and goes on when it cannot know", async () => {
    [status, retryAfter] = [403, "90"];
    // Polling keeps a pause of its own in its cursor; here the shared one has to do it.
    const forget = () => scratch.db.query("TRUNCATE poll_cursor");
    try {
      await poll();
      assert.equal(requests.length, 1);
      [status, retryAfter] = [200, null];
      await forget();
      const { text } = await poll();
      assert.equal(requests.length, 1, "the second process asked nothing");
      assert.match(text, /poll\.rate-limited/u);

      // The same without the shared record: the process says so once, and asks.
      await scratch.db.query("ALTER TABLE forge_pause RENAME TO forge_pause_away");
      await forget();
      const alone = await poll();
      assert.equal(alone.code, 0, alone.text);
      assert.ok(requests.length > 1, alone.text);
      assert.equal(alone.text.split("forge.pauses-not-shared.warn").length, 2, alone.text);
    } finally {
      [status, retryAfter] = [200, null];
      await scratch.db.query("ALTER TABLE IF EXISTS forge_pause_away RENAME TO forge_pause");
      await scratch.db.query("TRUNCATE forge_pause, job, delivery, processed_event, poll_cursor");
      requests.splice(0);
    }
  });

  it("queues a job for an open pull request and only reads the forge", async () => {
    pulls = [pullJson({ user: { login: "alice", id: 101, type: "User" } })];
    const result = await poll();
    assert.equal(result.code, 0, result.text);
    assert.deepEqual(await queued(), [
      { kind: "pr.opened", thread_key: "octo-org/widgets#7", state: "queued" },
    ]);
    assert.ok(requests.length > 0);
    assert.deepEqual(
      requests.filter((request) => !request.read),
      [],
    );
    assert.match(result.text, /"deferred":0/u);
    const stored = await scratch.db.query("SELECT cursor->>'repoId' AS id FROM poll_cursor");
    assert.deepEqual(stored.rows, [{ id: "11" }]);
    assert.ok(!result.text.includes(CREDENTIAL));
    assert.ok(!result.text.includes(testDatabaseUrl()));
  });

  it("queues nothing for an unchanged listing: the cursor outlives the process", async () => {
    // With the job and the delivery record gone, only the stored cursor can keep it from being queued again.
    await scratch.db.query("DELETE FROM job");
    await scratch.db.query("DELETE FROM delivery");
    assert.equal((await poll()).code, 0);
    assert.deepEqual(await queued(), []);
  });

  it("queues a label that was added, with the account that added it", async () => {
    pulls = [
      pullJson({
        user: { login: "alice", id: 101, type: "User" },
        labels: [{ name: "bot" }, { name: "docs" }, { name: "ready" }],
        updated_at: "2026-01-03T00:00:00Z",
      }),
    ];
    const result = await poll();
    assert.equal(result.code, 0);
    assert.match(result.text, /"deferred":0/u);
    const { rows } = await scratch.db.query<{ kind: string; payload: Record<string, unknown> }>(
      "SELECT kind, payload FROM job",
    );
    const labeled = rows.filter((row) => row.kind === "pr.labeled");
    assert.equal(labeled.length, 1, JSON.stringify(rows));
    assert.match(JSON.stringify(labeled[0]?.payload), /"101"/u);
    assert.ok(requests.every((request) => request.read));
  });

  it("reads an unchanged pull request again after an hour, only when it is opted in", async () => {
    const rereads = async (): Promise<number> => {
      const age = `UPDATE poll_cursor SET cursor = jsonb_set(cursor, '{prs,7,activityAt}', '"2026-01-01T00:00:00.000Z"')`;
      await scratch.db.query(age);
      requests.length = 0;
      assert.equal((await poll()).code, 0);
      return requests.filter((request) => request.line.endsWith("/pulls/7/reviews")).length;
    };
    const optIn = (shadow: boolean) =>
      scratch.db.query(
        "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ('octo-org/widgets#7', $1, now())",
        [shadow],
      );
    assert.equal(await rereads(), 0);
    await optIn(false);
    assert.equal(
      await rereads(),
      0,
      "the repository runs in shadow mode; a live opt-in is not its own",
    );
    await optIn(true);
    assert.equal(await rereads(), 1);
  });

  it("takes back a job whose worker went silent, and leaves a live one alone", async () => {
    await scratch.db.query("DELETE FROM job");
    const claimed = (pr: number, silent: string) =>
      scratch.db.query(
        `INSERT INTO job (kind, thread_key, dedupe_key, state, attempts, claimed_by, lease_token, claimed_at, heartbeat_at)
         VALUES ('run.fixer', $1, $1, 'claimed', 1, 'host-b:7:g1', $1, now() - interval '1 hour', now() - $2::text::interval)`,
        [`octo-org/widgets#${String(pr)}`, silent],
      );
    await claimed(30, "6 minutes");
    await claimed(31, "4 minutes");
    const result = await poll();
    assert.equal(result.code, 0, result.text);
    const { rows } = await scratch.db.query(
      "SELECT thread_key, state FROM job WHERE kind = 'run.fixer' ORDER BY id",
    );
    assert.deepEqual(rows, [
      { thread_key: "octo-org/widgets#30", state: "queued" },
      { thread_key: "octo-org/widgets#31", state: "claimed" },
    ]);
  });

  it("polls each forge at its own interval when a worker does the work that is due", async () => {
    const yaml = CONFIG.replace(
      /( {2}main:\n)([\s\S]*?)(default_forge)/u,
      (_all, _key, body: string, next: string) =>
        `  main:\n${body}  slow:\n${body.replace("enabled: true", "enabled: true, interval: 10m")}${next}`,
    ).replace(/$/u, "  octo-org/gadgets: { mode: shadow, forge: slow }\n");
    const { context } = contextOf(yaml);
    const { config } = await loadConfig({ ...context, path: "hail.yaml" });
    const base = await composeBase(config, runtimeOf(context), { schema: scratch.schema });
    const listed = async (minutesLater: number): Promise<string[]> => {
      await scratch.db.query(
        "UPDATE scheduled_task SET started_at = started_at - make_interval(mins => $1)",
        [minutesLater],
      );
      requests.length = 0;
      await runDueTasks(dueTasksOf(config, base), scheduleOf(config, base.db), {
        ...{ capabilities: new Set(), clock: systemClock, log: new MemoryLogger() },
        signal: new AbortController().signal,
      });
      return requests.flatMap(({ line }) => /octo-org\/(\w+)\/pulls$/u.exec(line)?.[1] ?? []);
    };
    status = 200;
    await scratch.db.query("TRUNCATE scheduled_task");
    try {
      assert.deepEqual(await listed(0), ["widgets", "gadgets"]);
      assert.deepEqual(await listed(1), [], "neither interval has passed");
      assert.deepEqual(await listed(2), ["widgets"], "the default of 2 minutes has, 10 have not");
      assert.deepEqual(await listed(8), ["widgets", "gadgets"]);
    } finally {
      await base.db.close();
    }
  });

  it("leaves a repository alone while another process polls it", async () => {
    status = 200;
    let arrived = (): void => undefined;
    let letGo = (): void => undefined;
    const listing = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const { context, out } = contextOf();
    const argv = ["poll", "--once", "--config", "hail.yaml", "--schema", scratch.schema];
    // The first process stops in the middle of its pass, with the code host slow to answer.
    const first = runCli(argv, {
      ...context,
      fetch: async (url, init) => {
        arrived();
        await gate;
        return fetch(url, init);
      },
    });
    try {
      await listing;
      requests.length = 0;
      const second = await poll();
      assert.equal(second.code, 0, second.text);
      assert.match(second.text, /"event":"poll\.repo\.busy"/u);
      assert.deepEqual(requests, [], "the second process asks the code host nothing");
    } finally {
      letGo();
    }
    assert.equal(await first, 0, out());
    assert.match((await poll()).text, /"event":"poll\.repo\.done"/u, "the right was given back");
  });

  it("exits 1 when a repository could not be read", async () => {
    status = 404;
    const result = await poll();
    assert.equal(result.code, 1);
    assert.match(result.text, /poll\.repo\.failed/u);
  });
});
