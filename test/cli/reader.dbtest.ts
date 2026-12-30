import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { composeLocalSite } from "../../src/cli/compose/localSite.js";
import { systemClock } from "../../src/cli/compose/runtime.js";
import { EXIT_OK, runCli } from "../../src/cli/run.js";
import { parseConfig } from "../../src/config/parse.js";
import { READER_SQL } from "../../scripts/reader-codes.js";
import { readerSql } from "./readerSql.js";
import { connectDb } from "../../src/core/db.js";
import type { Db } from "../../src/core/db.js";
import { STATUS_CODES, explainReason } from "../../src/core/statusReasons.js";
import { JOB_NEEDS } from "../../src/core/types/jobs.js";
import { readStatusHealth } from "../../src/core/statusHealth.js";
import { readMessage } from "../../src/web/changeMessage.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { minimal } from "../config/fixtures.js";
import { githubFetch, signIn } from "../web/support/signIn.js";
import { testContext, testRuntime } from "./support.js";

const HEAD = "2b".repeat(20);
const KEY = "octo-org/widgets#12";
/** Built here, because no address may stand in this repository. */
const MAIL = ["alice", "example.test"].join("@");
const HIDDEN = `Text that nobody may read. ${MAIL} /home/runner/hail`;

describe("the reader account", () => {
  const id = randomBytes(5).toString("hex");
  const [role, publisherRole, views, login, publisherLogin] = [
    `hail_reader_${id}`,
    `hail_publisher_${id}`,
    `hail_read_${id}`,
    `status_${id}`,
    `publish_${id}`,
  ];
  let scratch: TestDb;
  let reader: Db;
  let url: string;
  before(async () => {
    scratch = await openTestDb();
    const sql = await readerSql(role, publisherRole, views);
    await scratch.db.query(sql);
    await scratch.db.query(sql);
    await scratch.db.query(`CREATE ROLE ${login} LOGIN PASSWORD '${id}' IN ROLE ${role}`);
    await scratch.db.query(
      `CREATE ROLE ${publisherLogin} LOGIN PASSWORD '${id}' IN ROLE ${publisherRole}`,
    );
    const own = new URL(testDatabaseUrl());
    [own.username, own.password] = [login, id];
    url = own.href;
    reader = connectDb({ connectionString: url, schema: views, maxConnections: 1 });
  });
  after(async () => {
    await reader.close();
    await scratch.db.query(
      `DROP SCHEMA ${views} CASCADE; DROP SCHEMA ${views}_site CASCADE; DROP ROLE ${login}; DROP ROLE ${publisherLogin}; DROP ROLE ${publisherRole}; DROP ROLE ${role}`,
    );
    await scratch.close();
  });

  const names = async (schema: string, kind: string): Promise<string[]> => {
    const { rows } = await scratch.db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = $2",
      [schema, kind],
    );
    return rows.map(({ name }) => name).sort();
  };

  it("can read no table of Hail, and change nothing", async () => {
    const tables = await names(scratch.schema, "BASE TABLE");
    assert.ok(tables.length > 20);
    for (const table of tables) {
      const target = `${scratch.schema}.${table}`;
      for (const statement of [
        `SELECT 1 FROM ${target}`,
        `DELETE FROM ${target}`,
        `TRUNCATE ${target}`,
      ]) {
        await assert.rejects(reader.query(statement), { code: "42501" }, statement);
      }
    }
    for (const view of await names(views, "VIEW")) {
      await reader.query(`SELECT * FROM ${view}`);
      await assert.rejects(reader.query(`DELETE FROM ${view}`), { code: /42501|55000/u }, view);
    }
    await assert.rejects(reader.query(`CREATE TABLE ${views}.mine (a int)`), { code: "42501" });
  });

  it("lets only the publisher use keep, once per id and up to two hundred waiting rows", async () => {
    const own = new URL(testDatabaseUrl());
    [own.username, own.password] = [publisherLogin, id];
    const publisher = connectDb({ connectionString: own.href, schema: views, maxConnections: 1 });
    try {
      await assert.rejects(
        reader.query(
          `SELECT ${views}_site.keep('123e4567-e89b-42d3-a456-426614174000'::uuid, 'x', 'x')`,
        ),
      );
      const changeId = "123e4567-e89b-42d3-a456-426614174000";
      const kept = await publisher.query<{ keep: boolean }>(
        `SELECT ${views}_site.keep($1::uuid, $2, $3) AS keep`,
        [changeId, "signed but opaque", "a".repeat(86)],
      );
      assert.equal(kept.rows[0]?.keep, true);
      const duplicate = await publisher.query<{ keep: boolean }>(
        `SELECT ${views}_site.keep($1::uuid, $2, $3) AS keep`,
        [changeId, "other", "a".repeat(86)],
      );
      assert.equal(duplicate.rows[0]?.keep, false);
      await scratch.db.query(
        'INSERT INTO runtime_config (key, value) VALUES (\'site.settings\', \'{"version":1,"revision":3,"changes":[]}\'::jsonb)',
      );
      const tree = await publisher.query<{ key: string; value: unknown }>(
        `SELECT key, value FROM ${views}_site.runtime_config`,
      );
      assert.deepEqual(
        tree.rows.map(({ key }) => key),
        ["site.settings"],
      );
      assert.equal((tree.rows[0]?.value as { revision?: number }).revision, 3);
      const outcomes = await publisher.query(`SELECT * FROM ${views}_site.site_change`);
      assert.deepEqual(
        Object.keys(outcomes.rows[0] ?? {}).sort(),
        ["id", "state", "reason", "received_at", "settled_at"].sort(),
      );
      await assert.rejects(reader.query(`SELECT * FROM ${views}_site.runtime_config`));
      await assert.rejects(reader.query(`SELECT * FROM ${views}_site.site_change`));
      await assert.rejects(publisher.query(`SELECT * FROM ${scratch.schema}.site_change`));
      await assert.rejects(
        publisher.query(
          `INSERT INTO ${scratch.schema}.site_change (id, raw, signature) VALUES ('123e4567-e89b-42d3-a456-999999999998', 'x', 'x')`,
        ),
      );
      for (let index = 1; index < 200; index += 1) {
        const next = `123e4567-e89b-42d3-a456-${String(index).padStart(12, "0")}`;
        await publisher.query(`SELECT ${views}_site.keep($1::uuid, $2, $3)`, [
          next,
          "opaque",
          "a".repeat(86),
        ]);
      }
      const overflow = await publisher.query<{ keep: boolean }>(
        `SELECT ${views}_site.keep($1::uuid, $2, $3) AS keep`,
        ["123e4567-e89b-42d3-a456-999999999999", "opaque", "a".repeat(86)],
      );
      assert.equal(overflow.rows[0]?.keep, false);
    } finally {
      await publisher.close();
    }
  });

  it("holds no hidden text in any view, and hail status answers the same with it", async () => {
    const bad = JSON.stringify({
      why: HIDDEN,
      detail: HIDDEN,
      reason: "no-result",
      retryLimit: "limit-max-elapsed",
      retryAtCeiling: true,
      kind: HIDDEN,
      state: HIDDEN,
    });
    const conditions = JSON.stringify({
      because: [{ condition: HIDDEN, reason: "threads-unresolved" }, { reason: HIDDEN }],
      ...{ onlyIf: [], notice: { why: HIDDEN } },
    });
    const outcome = JSON.stringify({
      ...{ kind: "done", reason: "conflict", summary: HIDDEN },
      blockers: [{ id: "conflict", detail: HIDDEN }],
    });
    const cursor = JSON.stringify({
      prs: { 12: { state: "open", labels: [HIDDEN], textDigest: HIDDEN } },
    });
    const run = (sql: string, ...params: string[]) => scratch.db.query(sql, params);
    await run(
      "INSERT INTO site_change (id, raw, signature, before) VALUES ($1, $2, 'sig', $2)",
      "123e4567-e89b-42d3-a456-999999999997",
      HIDDEN,
    );
    await assert.rejects(reader.query(`SELECT * FROM ${views}_site.asked_here`));
    await run(
      "INSERT INTO thread (thread_key, repo, pr, head_sha) VALUES ($1, 'octo-org/widgets', 12, $2)",
      KEY,
      HEAD,
    );
    await run(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at, opted_in_by) VALUES ($1, false, now(), $2)",
      KEY,
      HIDDEN,
    );
    await run(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, payload, outcome, error, finished_at, claimed_by)
       VALUES ('run.merge', 'a', $1, 'done', jsonb_build_object('headSha', $2::text, 'detail', $3::text), $4::jsonb, $3, now(), $3)`,
      ...[KEY, HEAD, HIDDEN, outcome],
    );
    await run(
      `INSERT INTO effect (thread_key, kind, key, state, head, detail)
       VALUES ($1, 'notice.terminal', $2, 'confirmed', $2, $3::jsonb), ($1, 'review-post', 'x', 'confirmed', $2, $3::jsonb)`,
      ...[KEY, HEAD, bad],
    );
    await run(
      "INSERT INTO thread_wait (thread_key, head, reason, follow_up) VALUES ($1, $2, $3, $4::jsonb)",
      KEY,
      HEAD,
      HIDDEN,
      bad,
    );
    await run(
      "INSERT INTO hold (thread_key, id, reason, placed_by_id, placed_by_login) VALUES ($1, 'h', $2, $2, $2)",
      KEY,
      HIDDEN,
    );
    await run(
      `INSERT INTO hold (thread_key, id, reason, placed_by_id, placed_by_login, said_at)
       VALUES ('octo-org/widgets#13', 'stop:' || $1, $1, $1, $1, now())`,
      HIDDEN,
    );
    await run(
      `INSERT INTO command_consent (thread_key, shadow, stale, generation, state, by_id, by_login, comment_id, commented_at)
       VALUES ('octo-org/widgets#13', false, false, 1, 'off', $1, $1, $1, now())`,
      HIDDEN,
    );
    await run(
      `INSERT INTO verdict (id, thread_key, shadow, seq, head_sha, source, verdict, cycle, detail, runner)
       VALUES (gen_random_uuid(), $1, false, 1, $2, 'internal', 'pass', 1, $3::jsonb, $4)`,
      ...[KEY, HEAD, bad, HIDDEN],
    );
    await run(
      `INSERT INTO shadow_decision (thread_key, head_sha, commit_sha, outcome, detail, first_at, decided_at)
       VALUES ($1, $2, $2, 'would-not-merge', $3::jsonb, now(), now())`,
      ...[KEY, HEAD, conditions],
    );
    await run(
      "INSERT INTO poll_cursor (repo_key, cursor, revision) VALUES ('octo-org/widgets', $1::jsonb, 1)",
      cursor,
    );
    await run(
      `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, host, state, transcript_path, tool, tool_since, ended)
       VALUES ($2, '1', $1, false, $2, $2, $2, 'running', $2, $2, now(), $2)`,
      ...[KEY, HIDDEN],
    );
    await run(
      `INSERT INTO worker_presence (worker_id, instance_id, host, mode, capabilities, version)
       VALUES ($1, $1, $1, 'loop', ARRAY['agent', $1], $1)`,
      HIDDEN,
    );
    await run(
      `INSERT INTO limit_grant (thread_key, shadow, comment_id, head, granted_by_id, granted_by_login, granted_at, write_id)
       VALUES ($1, false, $3, $2, $3, $3, now() - interval '1 hour', gen_random_uuid())`,
      ...[KEY, HEAD, HIDDEN],
    );
    const presence = (await names(views, "VIEW")).find((view) => view.includes("worker_presence"));
    const shown = async () =>
      JSON.stringify((await reader.query(`SELECT version FROM ${String(presence)}`)).rows);
    assert.equal(await shown(), '[{"version":"unknown"}]', "only a version of Hail's own form");
    for (const version of [`1.2.3 (${"a".repeat(64)}+changed)`, "0.1.0-rc.1 (unknown)"]) {
      await run("UPDATE worker_presence SET version = $1", version);
      assert.equal(await shown(), JSON.stringify([{ version }]));
    }
    await run("UPDATE worker_presence SET version = $1", HIDDEN);
    await run(
      `INSERT INTO build_item (forge, repo_id, repo, issue, state, reason, opted_by, plan, ruling, branch, marker, parts)
       VALUES ('main', '4711', 'octo-org/widgets', 12, 'waiting', $1, $1, $2::jsonb, $2::jsonb, $1, $1, $3::jsonb)`,
      ...[HIDDEN, JSON.stringify({ text: HIDDEN })],
      JSON.stringify([{ number: 1, round: 1, issue: HIDDEN, title: HIDDEN, done: false }]),
    );
    await run("UPDATE build_item SET place = 4 WHERE issue = 12");
    const plannedAt = new Date("2026-12-28T10:00:00.000Z");
    const builtAt = new Date("2026-12-28T11:00:00.000Z");
    await run(
      "UPDATE build_item SET result = '{}'::jsonb, result_at = $1 WHERE issue = 12",
      builtAt.toISOString(),
    );
    await run(
      `INSERT INTO plan_answer (run_id, nonce, raw_answer, forge, repo_id, issue, created_at)
       VALUES ('reader-path-plan', $1, $1, 'main', '4711', 12, $2)`,
      HIDDEN,
      plannedAt.toISOString(),
    );
    assert.deepEqual(
      (await reader.query(`SELECT result_at FROM ${views}.build_item WHERE issue = 12`)).rows,
      [{ result_at: builtAt }],
    );
    assert.deepEqual(
      (await reader.query(`SELECT created_at FROM ${views}.plan_answer WHERE issue = 12`)).rows,
      [{ created_at: plannedAt }],
    );
    await run(
      "UPDATE thread SET order_kind = 'position', order_position = 2, ordered_by = '17', ordered_at = now() WHERE thread_key = $1",
      KEY,
    );
    assert.deepEqual(
      (await reader.query(`SELECT place, order_kind, order_position FROM ${views}.build_item`))
        .rows,
      [{ place: 4, order_kind: null, order_position: null }],
    );
    assert.deepEqual(
      (await reader.query(`SELECT order_kind, order_position FROM ${views}.thread`)).rows,
      [{ order_kind: "position", order_position: 2 }],
    );
    await run("UPDATE agent_run SET model = $1, effort = $1, failure = $1", HIDDEN);
    await run(
      `INSERT INTO usage_ledger (run_id, thread_key, repo, role, runner, model, state, estimated, started_at, expires_at)
       VALUES ($1, 'octo-org/widgets#12', $1, $1, $1, $1, 'settled', true, now(), now())`,
      HIDDEN,
    );
    await run(
      `INSERT INTO breaker (scope, scope_id, reason, opened_at, until)
       VALUES ('runner', $1, $2, now(), now() + interval '1 hour')`,
      ...[HIDDEN, HIDDEN],
    );
    await run(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, available_at)
       VALUES ($1, $1, $2, 'queued', now() - interval '1 minute')`,
      ...[HIDDEN, KEY],
    );
    await run(
      "INSERT INTO runtime_config (key, value) VALUES ('merge.kill_switch', $1::jsonb)",
      JSON.stringify(HIDDEN),
    );
    const hash = createHash("md5").update(HIDDEN).digest("hex");
    for (const [from, key] of [
      [reader, hash],
      [scratch.db, HIDDEN],
    ] as const) {
      const health = await readStatusHealth(from, new Map([[key, "codex" as const]]));
      const [pause] = health.pauses;
      assert.deepEqual([pause?.program, pause?.reason], ["codex", "other"]);
      assert.deepEqual([health.mergingStopped, health.oldestDue?.job], [true, "event"]);
    }
    for (const view of await names(views, "VIEW")) {
      const text = JSON.stringify((await reader.query(`SELECT * FROM ${view}`)).rows);
      assert.notEqual(text, "[]", view);
      for (const part of HIDDEN.split(" ").slice(-2))
        assert.ok(!text.includes(part), `${view}: ${text}`);
      assert.ok(!text.includes("nobody may read"), `${view}: ${text}`);
    }

    const ask = async (env: Record<string, string>, schema: string) => {
      const { context, out, err } = testContext({ env, connectDb });
      assert.equal(
        await runCli(["status", KEY, "--json", "--schema", schema], context),
        EXIT_OK,
        err(),
      );
      const { access, pullRequests, issues } = JSON.parse(out()) as Record<string, unknown>;
      assert.equal(Array.isArray(issues) && issues.length, 1);
      return { access, pullRequests, err: err() };
    };
    const full = await ask({ HAIL_DATABASE_URL: testDatabaseUrl() }, scratch.schema);
    const asReader = {
      HAIL_DATABASE_URL: "postgres://unused.invalid/x",
      HAIL_READ_DATABASE_URL: url,
    };
    const limited = await ask(asReader, views);
    assert.deepEqual(limited.pullRequests, full.pullRequests);
    assert.deepEqual([full.access, limited.access, limited.err], ["full", "read-only", ""]);
    assert.match(full.err, /can change everything.*HAIL_READ_DATABASE_URL/u);
  });

  it("keeps local requests once, enforces queue and account limits, and hides the view from readers", async () => {
    const own = new URL(testDatabaseUrl());
    [own.username, own.password] = [publisherLogin, id];
    const publisher = connectDb({ connectionString: own.href, schema: views, maxConnections: 1 });
    const result = (changeId: string, account: string) =>
      publisher.query<{ result: string }>(
        `SELECT ${views}_site.keep_here($1::uuid, $2, 'sig', 'what the person saw') AS result`,
        [changeId, JSON.stringify({ account })],
      );
    try {
      await scratch.db.query("TRUNCATE site_change");
      await assert.rejects(
        reader.query(`SELECT ${views}_site.keep_here(gen_random_uuid(), '{}', 'sig', 'seen')`),
      );
      assert.equal(
        (await result("123e4567-e89b-42d3-a456-999999999001", "1001")).rows[0]?.result,
        "kept",
      );
      assert.equal(
        (await result("123e4567-e89b-42d3-a456-999999999001", "2002")).rows[0]?.result,
        "kept",
      );
      const kept = await publisher.query<{ raw: string; before: string }>(
        `SELECT raw, before FROM ${views}_site.asked_here WHERE id = $1::uuid`,
        ["123e4567-e89b-42d3-a456-999999999001"],
      );
      assert.equal(kept.rows[0]?.raw, JSON.stringify({ account: "1001" }));
      assert.equal(kept.rows[0]?.before, "what the person saw");
      await publisher.query(`SELECT ${views}_site.keep($1::uuid, $2, 'sig')`, [
        "123e4567-e89b-42d3-a456-999999999004",
        "no JSON at all",
      ]);
      const withoutBefore = await publisher.query(
        `SELECT id FROM ${views}_site.asked_here WHERE id = $1::uuid`,
        ["123e4567-e89b-42d3-a456-999999999004"],
      );
      assert.deepEqual(withoutBefore.rows, []);
      await assert.rejects(
        reader.query(`SELECT raw FROM ${scratch.schema}.site_change WHERE before IS NULL`),
      );
      await assert.rejects(reader.query(`SELECT * FROM ${views}_site.asked_here`));
      for (let index = 2; index <= 20; index += 1) {
        const suffix = String(index).padStart(12, "0");
        assert.equal(
          (await result(`123e4567-e89b-42d3-a456-${suffix}`, "1001")).rows[0]?.result,
          "kept",
        );
      }
      assert.equal(
        (await result("123e4567-e89b-42d3-a456-999999999002", "1001")).rows[0]?.result,
        "too-many",
      );
      await scratch.db.query("TRUNCATE site_change");
      for (let index = 1; index <= 50; index += 1) {
        const suffix = String(index).padStart(12, "0");
        assert.equal(
          (await result(`123e4567-e89b-42d3-a456-${suffix}`, String(3000 + index))).rows[0]?.result,
          "kept",
        );
      }
      assert.equal(
        (await result("123e4567-e89b-42d3-a456-999999999003", "4000")).rows[0]?.result,
        "full",
      );
      await scratch.db.query("UPDATE site_change SET received_at = now() - interval '2 hours'");
      for (let index = 51; index <= 200; index += 1) {
        const suffix = String(index).padStart(12, "0");
        await publisher.query(`SELECT ${views}_site.keep($1::uuid, '{}', 'sig')`, [
          `123e4567-e89b-42d3-a456-${suffix}`,
        ]);
      }
      assert.equal(
        (await result("123e4567-e89b-42d3-a456-999999999005", "6006")).rows[0]?.result,
        "full",
      );
    } finally {
      await publisher.close();
    }
  });

  it("takes a change from the form at the site on this computer to Hail", async () => {
    await scratch.db.query("TRUNCATE site_change");
    const origin = "http://localhost:8081";
    const pair = generateKeyPairSync("ed25519");
    const privateKey = `ed25519-private:${pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64url")}`;
    const publicKey = `ed25519-public:${pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url")}`;
    const readers = [{ accounts: ["1001"], repos: "all" }];
    const raw = minimal({
      website: {
        local: { origin, readers },
        changes: { enabled: true, accounts: ["1001"], public_keys: [publicKey] },
      },
    });
    const siteWith = (login: string) => {
      const own = new URL(testDatabaseUrl());
      [own.username, own.password] = [login, id];
      const { runtime } = testRuntime({
        env: {
          HAIL_READ_DATABASE_URL: own.href,
          HAIL_WEBSITE_SESSION_SECRET: "invented session text for local tests only",
          HAIL_WEBSITE_GITHUB_CLIENT_ID: "invented-client",
          HAIL_WEBSITE_GITHUB_CLIENT_SECRET: "invented-client-text",
          HAIL_WEBSITE_CHANGES: "on",
          HAIL_WEBSITE_CHANGE_KEY: privateKey,
        },
        ...{ clock: systemClock, fetch: githubFetch(1001) },
        // The schema of this test has a name of its own.
        connectDb: (options) => {
          const db = connectDb({ ...options, schema: views });
          const query = db.query.bind(db);
          db.query = (sql: string, params) =>
            query(sql.replaceAll("hail_site.", `${views}_site.`), params);
          return db;
        },
      });
      const said: string[] = [];
      return {
        said,
        handle: composeLocalSite(parseConfig(raw), raw, runtime, (e) => said.push(e)),
      };
    };

    const { handle, said } = siteWith(publisherLogin);
    const cookie = await signIn(handle);
    const post = (path: string, fields: Record<string, string>, from = origin) =>
      handle({
        ...{ method: "POST", path },
        headers: { cookie, origin: from, "content-type": "application/x-www-form-urlencoded" },
        body: Buffer.from(new URLSearchParams(fields).toString()),
      });
    const form = { path: "build.attempts", repo: "octo-org/widgets", value: "1", until: "" };
    const preview = await post("/settings/preview", form);
    assert.equal(preview.status, 200, said.join());
    const draft = /name="draft" value="([^"]+)"/u.exec(String(preview.body))?.[1] ?? "";
    const waiting = () =>
      scratch.db.query<{ raw: string; signature: string }>(
        "SELECT raw, signature FROM site_change",
      );
    // Any page in the same browser can send a form to this computer.
    assert.equal(
      (await post("/settings/confirm", { draft }, "http://foreign.example")).status,
      400,
    );
    assert.equal((await waiting()).rows.length, 0);
    assert.equal((await post("/settings/confirm", { draft })).status, 303);
    const [row] = (await waiting()).rows;
    assert.ok(row !== undefined);
    const message = readMessage([publicKey], row.raw, row.signature, {
      ...{ sites: [origin], now: new Date() },
    });
    assert.ok(message.ok);
    assert.equal(message.message.account, "1001");
    const history = await handle({ method: "GET", path: "/settings/history", headers: { cookie } });
    assert.match(String(history.body), /Tries for each issue/u);

    // With a login that can only read, the status is there and the settings are not.
    const plain = siteWith(login);
    const session = { cookie: await signIn(plain.handle) };
    const ask = async (path: string) =>
      (await plain.handle({ method: "GET", path, headers: session })).status;
    assert.deepEqual([await ask("/"), await ask("/settings"), await ask("/")], [200, 404, 200]);
    assert.deepEqual(
      plain.said.filter((event) => event === "site.settings.unread"),
      ["site.settings.unread"],
    );
  });

  it("is all that the status site on this computer needs", async () => {
    const config = parseConfig(
      minimal({
        website: {
          local: {
            origin: "http://localhost:8081",
            readers: [{ accounts: ["1001"], repos: "all" }],
          },
        },
      }),
    );
    const { runtime } = testRuntime({
      env: {
        HAIL_READ_DATABASE_URL: url,
        HAIL_WEBSITE_SESSION_SECRET: "invented session text for local tests only",
        HAIL_WEBSITE_GITHUB_CLIENT_ID: "invented-client",
        HAIL_WEBSITE_GITHUB_CLIENT_SECRET: "invented-client-text",
      },
      clock: systemClock,
      fetch: githubFetch(1001),
      connectDb: (options) => {
        assert.equal(options.schema, "hail_read");
        return connectDb({ ...options, schema: views });
      },
    });
    const events: string[] = [];
    const handle = composeLocalSite(config, {}, runtime, (event) => events.push(event));
    const cookie = await signIn(handle);
    const answer = await handle({ method: "GET", path: "/", headers: { cookie } });
    assert.equal(answer.status, 200, events.join());
    assert.match(String(answer.body), /Sign out/u);
  });

  it("tells whom a merge waits for, and not which files a pull request changes", async () => {
    const key = "octo-org/gizmos#14";
    const run = (sql: string, ...params: string[]) => scratch.db.query(sql, params);
    await run(
      `INSERT INTO thread (thread_key, repo, pr, head_sha) VALUES ($1, 'octo-org/gizmos', 14, $2)`,
      ...[key, HEAD],
    );
    await run(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, false, now())",
      key,
    );
    await run(
      `INSERT INTO thread_wait (thread_key, head, reason, expires_at)
       VALUES ($1, $2, 'merge-turn', now() + interval '1 hour')`,
      ...[key, HEAD],
    );
    const place = { paths: ["plans/launch.md"], behind: "octo-org/gizmos#12" };
    await run(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       VALUES ($1, 'merge-line', 'place', 'confirmed', $2::jsonb)`,
      ...[key, JSON.stringify({ ...place, front: 12, shared: true })],
    );
    const seen = await reader.query("SELECT detail FROM effect WHERE kind = 'merge-line'");
    assert.equal(seen.rows.length, 1);
    assert.doesNotMatch(JSON.stringify(seen.rows), /launch|gizmos/u);
    const { context, out, err } = testContext({ env: { HAIL_READ_DATABASE_URL: url }, connectDb });
    assert.equal(await runCli(["status", key, "--schema", views], context), EXIT_OK, err());
    assert.match(
      out(),
      /It waits for #12, which changes the same files \(`queue\.conflict_order`\)\./u,
    );
  });

  it("lets no word pass that only looks like a code", async () => {
    const word = "secret-launch";
    const key = "octo-org/gadgets#13";
    const json = JSON.stringify({
      kind: word,
      reason: word,
      retryLimit: word,
      state: word,
      headSha: word,
    });
    const blockers = JSON.stringify({
      ...{ kind: "done", reason: word },
      blockers: [
        { id: "checks-green", detail: word },
        { id: word },
        { id: "x", detail: "conflict" },
      ],
    });
    const run = (sql: string, ...params: string[]) => scratch.db.query(sql, params);
    await run(
      `INSERT INTO thread (thread_key, repo, pr, head_sha) VALUES ($1, 'octo-org/gadgets', 13, $2)`,
      ...[key, word],
    );
    await run(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, false, now())",
      key,
    );
    await run(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, payload, outcome, wait_reason, finished_at)
       VALUES ('run.merge', 'b', $1, 'done', $2::jsonb, $3::jsonb, $4, now()), ($4, 'c', $1, 'done', $2::jsonb, $2::jsonb, $4, now())`,
      ...[key, json, blockers, word],
    );
    await run(
      `INSERT INTO effect (thread_key, kind, key, state, head, detail)
       VALUES ($1, 'fix-push', $2, 'confirmed', $2, $3::jsonb)`,
      ...[key, word, json],
    );
    await run(
      "INSERT INTO thread_wait (thread_key, head, reason, follow_up) VALUES ($1, $2, $2, $3::jsonb)",
      ...[key, word, json],
    );
    await run(
      `INSERT INTO verdict (id, thread_key, shadow, seq, head_sha, source, verdict, cycle, detail)
       VALUES (gen_random_uuid(), $1, false, 1, $2, $2, 'pass', 1, '{}')`,
      ...[key, word],
    );
    await run(
      `INSERT INTO shadow_decision (thread_key, head_sha, commit_sha, outcome, detail, first_at, decided_at)
       VALUES ($1, $2, $2, 'would-not-merge', $3::jsonb, now(), now())`,
      ...[key, HEAD, JSON.stringify({ because: [{ reason: word }], onlyIf: [{ reason: word }] })],
    );
    await run(
      `INSERT INTO poll_cursor (repo_key, cursor, revision) VALUES ('octo-org/gadgets', $1::jsonb, 1)`,
      JSON.stringify({ prs: { 13: { state: word }, [word]: { state: "open" } } }),
    );
    await run(
      `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, host, state, tool, tool_since)
       VALUES ('w', '2', $1, false, $2, $2, $2, 'running', $2, now()), ('b', '2', $1, false, $2, $2, $2, 'running', 'Bash', now())`,
      ...[key, word],
    );
    // A model and an effort may look like this word: they are names that get out.
    await run(
      `INSERT INTO usage_ledger (run_id, thread_key, repo, role, runner, state, estimated, started_at, expires_at)
       VALUES ($2, $1, $2, $2, $2, 'settled', true, now(), now())`,
      ...[key, word],
    );
    const { rows: tools } = await reader.query("SELECT tool FROM agent_run WHERE job_id = '2'");
    assert.deepEqual(tools.map(({ tool }) => tool).sort(), ["Bash", "other"]);
    for (const view of await names(views, "VIEW")) {
      const text = JSON.stringify((await reader.query(`SELECT * FROM ${view}`)).rows);
      assert.ok(!text.includes(word), `${view}: ${text}`);
    }
    const env = { HAIL_READ_DATABASE_URL: url };
    for (const flags of [[], ["--json"]]) {
      const { context, out, err } = testContext({ env, connectDb });
      const argv = ["status", key, ...flags, "--schema", views];
      assert.equal(await runCli(argv, context), EXIT_OK, err());
      assert.match(out(), /The reason is not known to this version of hail status\./u);
      assert.match(out(), /The branch conflicts/u, "a known code still passes");
      assert.doesNotMatch(out(), /secret|launch|The required checks passed/u);
    }
  });

  it("knows the same codes as hail status, and the steps that Hail has", async () => {
    const wrapped = STATUS_CODES.flatMap((code) => [
      ...[code, `${code}-again`, `${code}-expired`, `${code}-expired-again`, `no-progress-${code}`],
      ...[`${code}-launch`, `launch-${code}`, `${code}-pending`, `limit-${code}`, `${code} x`],
    ]);
    const { rows } = await scratch.db.query<{ code: string; passed: string }>(
      `SELECT code, ${views}.code(code) AS passed FROM unnest($1::text[]) code`,
      [wrapped],
    );
    assert.equal(rows.length, wrapped.length);
    for (const { code, passed } of rows) {
      const { known, sentence } = explainReason(code);
      assert.equal(passed !== "", known, code);
      if (known) assert.equal(explainReason(passed).sentence, sentence, code);
    }
    const sql = await readFile(READER_SQL, "utf8");
    const steps = Object.keys(JOB_NEEDS).filter((kind) => kind.startsWith("run."));
    assert.ok(steps.length > 8);
    for (const step of steps) assert.ok(sql.includes(`'${step}'`), step);
  });
});
