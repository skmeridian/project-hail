// Two processes on one Postgres: each has its own connections, its own code host and its own
// clock, and one is refused by the code host.
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";

import { composeForges } from "../../../src/cli/compose/forges.js";
import { composeSecrets } from "../../../src/cli/compose/secrets.js";
import { parseConfig } from "../../../src/config/parse.js";
import { connectDb } from "../../../src/core/db.js";
import type { Db } from "../../../src/core/db.js";
import { PgForgePauses } from "../../../src/core/forgePauses.js";
import { LONGEST_PAUSE_MS } from "../../../src/forge/rateBudget.js";
import { SharedPauses } from "../../../src/forge/sharedPauses.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { RateLimited } from "../../../src/forge/types.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb, testDatabaseUrl } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeConfigFiles } from "../../fakes/configFiles.js";
import { MemoryLogger } from "../../fakes/logger.js";

const CREDENTIAL = "invented-bot-credential-value";
const CONFIG = parseConfig(
  minimal({
    secrets: { bot: "env:BOT" },
    forges: {
      main: {
        kind: "github",
        auth: { type: "token", token: "${secret:bot}" },
        bot_id: "4000",
        webhook: { enabled: false },
        polling: { enabled: true },
        pacing: { write_spacing: "2s" },
      },
    },
    repos: { "octo-org/widgets": { mode: "live" } },
  }),
);
const REPO = { forgeId: "main", slug: "octo-org/widgets" };
/** The answer to the question for the entry in the merge queue; the removal needs none of it. */
const ENTRY = {
  data: {
    repository: {
      pullRequest: {
        ...{ id: "PR_node7", headRefOid: "a".repeat(40) },
        mergeQueueEntry: { id: "MQE_1", state: "QUEUED", enqueuedAt: "2026-01-01T00:00:00Z" },
      },
    },
  },
};

describe("a rate limit that one process met, against Postgres", () => {
  let scratch: TestDb;
  const open: Db[] = [];
  before(async () => {
    scratch = await openTestDb();
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.close()));
    await scratch.db.query("TRUNCATE forge_pause");
  });
  after(async () => {
    await scratch.close();
  });

  /** One process. Its clock may be wrong; `refusal` is what the code host answers, if any. */
  async function processAt(start: string) {
    const clock = new FakeClock(new Date(start));
    const log = new MemoryLogger();
    const sent: string[] = [];
    const host: { refusal: Readonly<Record<string, string>> | null; spent?: string } = {
      refusal: null,
    };
    const fetch: FetchFn = (url, { method }) => {
      sent.push(method);
      const { refusal, spent } = host;
      const headers = {
        ...{ "content-type": "application/json", ...refusal },
        ...(spent === undefined ? {} : { "x-ratelimit-reset": spent }),
      };
      const rest = method === "GET" ? { id: 5001, default_branch: "main" } : [];
      const answer = spent === undefined ? ENTRY : { errors: [{ type: "RATE_LIMITED" }] };
      const body = url.endsWith("/graphql") ? answer : rest;
      return Promise.resolve({
        status: refusal === null ? 200 : 403,
        headers: {
          forEach: (callback) => {
            for (const [name, value] of Object.entries(headers)) callback(value, name);
          },
        },
        text: () => Promise.resolve(JSON.stringify(refusal === null ? body : { message: "slow" })),
      });
    };
    const connectionString = testDatabaseUrl();
    const db = connectDb({ connectionString, schema: scratch.schema, maxConnections: 2 });
    open.push(db);
    const pauses = new SharedPauses({ clock, log });
    pauses.use(new PgForgePauses(db));
    const env = { BOT: CREDENTIAL };
    const secrets = composeSecrets(CONFIG, {
      ...{ env, files: new FakeConfigFiles({}) },
      now: () => clock.now(),
    });
    const forges = await composeForges(CONFIG, { secrets, fetch, clock, log, pauses });
    const main = forges.get("main");
    const read = () => main.repo.defaultBranch(REPO);
    const write = async () => {
      await main.labels?.add({ kind: "pr", repo: REPO, number: 7 }, ["hail:ready"]);
    };
    const dequeue = async () => {
      await main.mergeQueue?.dequeue({ repo: REPO, number: 7 });
    };
    return { clock, sent, host, read, write, dequeue, log };
  }
  const minutesLeft = (error: unknown, clock: FakeClock): number => {
    assert.ok(error instanceof RateLimited, String(error));
    return Math.round((error.resetAt.getTime() - clock.now().getTime()) / 60_000);
  };

  it("stops the writes of the other for three minutes, lets it read, and slows it afterwards", async () => {
    const one = await processAt("2026-01-01T00:00:00Z");
    const two = await processAt("2026-01-01T09:30:00Z");
    one.host.refusal = { "retry-after": "20" };
    await assert.rejects(one.write(), RateLimited);
    const { rows } = await scratch.db.query("SELECT forge, holder, bucket, scope FROM forge_pause");
    assert.deepEqual(rows, [
      {
        ...{ forge: "https://api.github.com", holder: "account:4000" },
        ...{ bucket: "* writes", scope: "secondary" },
      },
    ]);

    // Its clock is hours ahead; the pause is three minutes there too.
    await assert.rejects(two.write(), (error) => minutesLeft(error, two.clock) === 3);
    assert.equal(await two.read(), "main");
    assert.deepEqual(two.sent, ["GET"]);

    // The three minutes pass. A process that begins only now was never refused itself.
    await scratch.db.query("UPDATE forge_pause SET blocked_until = blocked_until - interval '4m'");
    const three = await processAt("2026-01-01T00:04:00Z");
    await three.write();
    const from = three.clock.now().getTime();
    const second = three.write();
    for (let step = 0; step < 100 && three.sent.length < 2; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (three.sent.length < 2) three.clock.advance(100);
    }
    await second;
    const gap = three.clock.now().getTime() - from;
    assert.ok(gap >= 4000 && gap < 5000, `twice the two seconds, not ${String(gap)} ms`);
  });

  it("lets the other take an entry out of the merge queue while writes are paused, and nothing else", async () => {
    const one = await processAt("2026-01-01T00:00:00Z");
    const two = await processAt("2026-01-01T00:00:00Z");
    one.host.refusal = { "retry-after": "20" };
    await assert.rejects(one.write(), RateLimited);
    await two.dequeue();
    assert.deepEqual(two.sent, ["POST", "POST"], "the question for the entry, and the removal");
    // A process of its own, so that no gap after an earlier write has to pass.
    await assert.rejects((await processAt("2026-01-01T00:00:00Z")).write(), RateLimited);

    // A refused read pauses everything.
    await assert.rejects(one.read(), RateLimited);
    const three = await processAt("2026-01-01T00:00:00Z");
    await assert.rejects(three.dequeue(), RateLimited);
    assert.deepEqual(three.sent, []);
  });

  it("stops everything of the other until the reset of an hour that is spent", async () => {
    const one = await processAt("2026-01-01T00:00:00Z");
    const two = await processAt("2026-01-01T00:00:00Z");
    const reset = one.clock.now().getTime() / 1000 + 1800;
    one.host.refusal = {
      ...{ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0" },
      ...{ "x-ratelimit-reset": String(reset), "x-ratelimit-resource": "core" },
    };
    await assert.rejects(one.read(), RateLimited);
    await assert.rejects(two.read(), (error) => minutesLeft(error, two.clock) === 30);
    await assert.rejects(two.write(), RateLimited);
    assert.deepEqual(two.sent, []);
  });

  it("stops the GraphQL requests of the other when a limit comes with status 200", async () => {
    const one = await processAt("2026-01-01T00:00:00Z");
    const two = await processAt("2026-01-01T00:00:00Z");
    one.host.spent = String(one.clock.now().getTime() / 1000 + 1800);
    await assert.rejects(one.dequeue(), RateLimited);
    await assert.rejects(two.dequeue(), (error) => minutesLeft(error, two.clock) === 30);
    assert.deepEqual(two.sent, []);
    assert.equal(await two.read(), "main", "the REST requests have a limit of their own");
  });

  it("lets every process ask again after two hours, however far away the reset is", async () => {
    const [one, two] = [await processAt("2026-01-01T00:00:00Z"), await processAt("2020-01-01")];
    one.host.refusal = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "99999999999" };
    await assert.rejects(one.read(), RateLimited);
    await assert.rejects(two.read(), (error) => minutesLeft(error, two.clock) === 120);

    // The same for a row that says more, whoever wrote it. Reading it again does not renew it.
    await scratch.db.query("UPDATE forge_pause SET blocked_until = '2999-01-01'");
    const three = await processAt("2026-01-01T00:00:00Z");
    await assert.rejects(three.read(), (error) => minutesLeft(error, three.clock) === 120);
    const until =
      "SELECT blocked_until, blocked_until < now() + interval '2h' AS near FROM forge_pause";
    const { rows } = await scratch.db.query<{ near: boolean }>(until);
    assert.equal(rows[0]?.near, true);
    await assert.rejects((await processAt("2026-01-01T00:00:00Z")).read(), RateLimited);
    assert.deepEqual((await scratch.db.query(until)).rows, rows);
    assert.deepEqual([two.sent, three.sent], [[], []]);

    await scratch.db.query("UPDATE forge_pause SET blocked_until = blocked_until - interval '2h'");
    const later = await processAt("2026-01-01T02:00:00Z");
    assert.equal(await later.read(), "main");
  });

  it("keeps the longer pause, whoever writes last", async () => {
    const store = new PgForgePauses(scratch.db);
    const pause = { forge: "https://git.example.test", holder: "account:4000", bucket: "core" };
    const lengths = [40_000, 90_000, 10_000, 60_000];
    await Promise.all(
      lengths.map((leftMs) => store.extend({ ...pause, scope: "secondary", leftMs })),
    );
    const [only, ...others] = await store.read(0, LONGEST_PAUSE_MS);
    assert.equal(others.length, 0);
    assert.ok(only !== undefined && only.leftMs > 80_000 && only.leftMs <= 90_000);
    await scratch.db.query("UPDATE forge_pause SET blocked_until = now() - interval '9 minutes'");
    assert.equal((await store.read(0, LONGEST_PAUSE_MS)).length, 0);
    assert.ok(
      ((await store.read(600_000, LONGEST_PAUSE_MS))[0]?.leftMs ?? 0) < 0,
      "ended, and still slowing",
    );
  });
});
