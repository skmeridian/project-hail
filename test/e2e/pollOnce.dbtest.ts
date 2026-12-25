import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { systemClock } from "../../src/cli/compose/runtime.js";
import { runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import type { FetchFn } from "../../src/forge/transport.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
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

describe("hail poll --once, end to end", () => {
  let scratch: TestDb;
  let pulls: unknown[] = [];
  let status = 200;
  const requests: string[] = [];
  const fetch: FetchFn = (url, init) => {
    requests.push(`${init.method} ${new URL(url).pathname}`);
    const listing = url.includes("/repos/octo-org/widgets/pulls?");
    return Promise.resolve({
      status,
      headers: { forEach: (callback) => void callback("application/json", "content-type") },
      text: () => Promise.resolve(JSON.stringify(listing ? pulls : [])),
    });
  };

  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  const poll = async (): Promise<{ code: number; text: string }> => {
    const { context, out, err } = testContext({
      env: { HAIL_BOT_CREDENTIAL: CREDENTIAL, HAIL_DATABASE_URL: testDatabaseUrl() },
      files: new FakeConfigFiles({ "hail.yaml": CONFIG }),
      clock: systemClock,
      connectDb,
      readMigrations: () => readMigrations(),
      fetch,
    });
    const code = await runCli(
      ["poll", "--once", "--config", "hail.yaml", "--schema", scratch.schema],
      context,
    );
    return { code, text: out() + err() };
  };
  const queued = async (): Promise<unknown[]> =>
    (await scratch.db.query("SELECT kind, thread_key, state FROM job ORDER BY id")).rows;

  it("queues a job for an open pull request and only reads the forge", async () => {
    pulls = [pullJson({ user: { login: "alice", id: 101, type: "User" } })];
    const result = await poll();
    assert.equal(result.code, 0, result.text);
    assert.deepEqual(await queued(), [
      { kind: "pr.opened", thread_key: "octo-org/widgets#7", state: "queued" },
    ]);
    assert.ok(requests.length > 0);
    assert.ok(requests.every((request) => request.startsWith("GET ")));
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

  it("exits 1 when a repository could not be read", async () => {
    status = 404;
    const result = await poll();
    assert.equal(result.code, 1);
    assert.match(result.text, /poll\.repo\.failed/u);
  });
});
