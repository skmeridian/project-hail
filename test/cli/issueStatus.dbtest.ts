import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { READER_SQL } from "../../scripts/reader-codes.js";
import { connectDb } from "../../src/core/db.js";
import type { SqlParam } from "../../src/core/db.js";
import { readStatus } from "../../src/core/statusRead.js";
import { formatIssueThreadKey } from "../../src/util/threadKey.js";
import { ENV_READ_DATABASE_URL } from "../../src/cli/commands/status.js";
import {
  ENV_WEBSITE_PUSH_SECRET,
  publishStatusCommand,
} from "../../src/cli/commands/publishStatus.js";
import { parseEnvelope } from "../../src/web/wire.js";
import { testContext } from "./support.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";

const SECRET = "Invented-text-nobody-may-read";
const EFFECTS = {
  terminal: "notice.terminal",
  merge: "merge",
  fixPush: "fix-push",
  onRefused: "command.on-refused",
  shadowFlag: "shadow",
  line: "merge-line",
};

async function readerSql(role: string, schema: string): Promise<string> {
  const file = await readFile(READER_SQL, "utf8");
  return file
    .replaceAll("hail_reader", role)
    .replaceAll("hail_read.", `${schema}.`)
    .replaceAll(/\bhail_read\b/gu, schema);
}

/** What a reader of these repositories on the default code host may see. */
const seen = (...slugs: string[]) => ({
  defaultForge: "main",
  list: slugs.map((slug) => ({ forge: "main", slug })),
});

describe("issue status reader", () => {
  const id = randomBytes(5).toString("hex");
  const role = `hail_reader_${id}`;
  const schema = `hail_read_${id}`;
  const login = `status_${id}`;
  let owner: TestDb;
  let reader: ReturnType<typeof connectDb>;
  before(async () => {
    owner = await openTestDb();
    await owner.db.query(await readerSql(role, schema));
    await owner.db.query(`CREATE ROLE ${login} LOGIN PASSWORD '${id}' IN ROLE ${role}`);
    const url = new URL(testDatabaseUrl());
    url.username = login;
    url.password = id;
    reader = connectDb({ connectionString: url.href, schema, maxConnections: 1 });
    const add = (issue: number, state: string, more: Record<string, SqlParam> = {}) => {
      const row = { ...{ forge: "main", repo_id: "4711", repo: "octo-org/widgets" }, issue, state };
      const all: Record<string, SqlParam> = { ...row, ...more };
      const names = Object.keys(all);
      return owner.db.query(
        `INSERT INTO build_item (${names.join(", ")})
         VALUES (${names.map((_, at) => `$${String(at + 1)}`).join(", ")})`,
        Object.values(all),
      );
    };
    const question = { question_comment_id: "77", question_at: "2026-12-01T10:00:00Z" };
    const texts = {
      ...{
        plan: JSON.stringify({ change: SECRET }),
        ruling: JSON.stringify({ concerns: [SECRET] }),
      },
      ...{ opted_by: SECRET, branch: SECRET, marker: SECRET, opted_at: "2026-12-01T09:00:00Z" },
    };
    await add(12, "question", {
      reason: "build-plan-approval",
      plan_number: 2,
      ...question,
      ...texts,
    });
    await add(13, "planning", { reason: "build-plan", waits_for: 12, parent_issue: 9, part: 2 });
    const parts = [
      { number: 1, round: 1, issue: 5, created: true, linked: true, done: true },
      { number: 1, round: 2, issue: 13, created: true, linked: true, done: false },
    ];
    await add(9, "split", { reason: "build-split", round: 2, parts: JSON.stringify(parts) });
    await add(14, "stopped", { reason: SECRET });
    await add(15, "stopped", { reason: "build-stopped", updated_at: "2026-01-01T00:00:00Z" });
    await add(16, "done", { reason: "build-done" });
    await add(12, "waiting", { repo_id: "99", repo: "octo-org/gadgets" });
    await add(16, "done", { forge: "other", repo_id: "5", reason: "build-done" });
    const key = formatIssueThreadKey("main", "4711", 13);
    const { rows } = await owner.db.query<{ id: string }>(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_by, claimed_at, heartbeat_at)
       VALUES ('run.build-look', 'look-13', $1, 'claimed', 'w', now(), now())
       RETURNING id::text`,
      [key],
    );
    await owner.db.query(
      `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, host, state, tool, tool_since)
       VALUES ('r1', $1, $2, false, 'plan', 'alpha', 'h', 'running', 'Grep', now())`,
      [rows[0]?.id ?? null, key],
    );
    // One at work, one done, one whose cost Hail guessed, and one that nobody settled.
    await owner.db.query(
      `INSERT INTO usage_ledger (run_id, thread_key, repo, role, runner, model, state, input_tokens,
         output_tokens, cost_usd, duration_ms, estimated, started_at, expires_at)
       SELECT run, $1, 'octo-org/widgets', 'plan', 'alpha', 'model.v2', state, tokens, 4, 0.125, 900,
              guessed, now() - age, now() + interval '1 hour'
         FROM (VALUES ('r1', 'reserved', 1000, true, interval '0'),
                      ('r0', 'settled', 17, false, interval '1 hour'),
                      ('r-1', 'settled', 6, true, interval '2 hours'),
                      ('r-2', 'expired', 1000, true, interval '3 hours'))
              AS u (run, state, tokens, guessed, age)`,
      [key],
    );
  });
  after(async () => {
    await reader.close();
    await owner.db.query(`DROP SCHEMA ${schema} CASCADE; DROP ROLE ${login}; DROP ROLE ${role}`);
    await owner.close();
  });

  const both = async (filter: Parameters<typeof readStatus>[1]) => {
    const [own, read] = [
      await readStatus(owner.db, filter, EFFECTS),
      await readStatus(reader, filter, EFFECTS),
    ];
    const plain = ({ issues }: typeof own) => issues.map(({ facts }) => ({ ...facts, reason: "" }));
    assert.deepEqual(plain(read), plain(own), "the reader's views hold the same facts");
    assert.equal(read.issueTotal, own.issueTotal);
    return read;
  };

  it("tells both accounts alike what happened and when, of this issue only", async () => {
    const answered = (run: string, repoId: string, issue: number, at: string) =>
      owner.db.query(
        `INSERT INTO plan_answer (run_id, nonce, raw_answer, forge, repo_id, issue, created_at)
         VALUES ($1, $1, $2, 'main', $3, $4, $5)`,
        [run, SECRET, repoId, issue, at],
      );
    await answered("plan-1", "4711", 12, "2026-12-01T09:30:00Z");
    await answered("plan-2", "4711", 12, "2026-12-01T09:50:00Z");
    await answered("plan-3", "99", 12, "2026-12-01T09:40:00Z");
    await owner.db.query(
      `UPDATE build_item SET result = '{"commit":"a","planDigest":"b","base":"c"}', result_at = '2026-12-01T11:00:00Z'
        WHERE repo_id = '4711' AND issue = 12`,
    );
    const { issues } = await both({ repos: null, repo: "octo-org/widgets" });
    const facts = issues.find((entry) => entry.facts.issue === 12)?.facts;
    assert.deepEqual(
      facts?.path?.map(({ step, at }) => [step, at.toISOString().slice(11, 16)]),
      [
        ["built", "11:00"],
        ["planned", "09:50"],
        ["planned", "09:30"],
        ["opted-in", "09:00"],
      ],
    );
  });

  it("gives the unfinished issues and the ones that stopped lately, to both accounts alike", async () => {
    const list = await both({ repos: null, repo: "octo-org/widgets" });
    assert.deepEqual(
      list.issues.map(({ facts, status }) => [facts.issue, status.state]),
      [
        [12, "needs-approval"],
        [14, "stopped"],
        [13, "working"],
        [9, "split"],
      ],
    );
    assert.equal(list.issueCounts.get("working"), 1);
    const [asked, , working, split] = list.issues;
    assert.equal(asked?.status.command, "bot:approve 2");
    assert.match(working?.status.doing ?? "", /Grep/u, "the key is that of formatIssueThreadKey");
    assert.equal(working?.facts.repoId, "4711");
    const usage = list.work.get(formatIssueThreadKey("main", "4711", 13));
    const { runCount, tokens, costUsd, unpriced } = usage ?? {};
    assert.deepEqual([runCount, tokens, costUsd, unpriced], [4, 31, 0.125, 3]);
    assert.deepEqual(
      usage?.runs.map((run) => [run.ended, run.tokens, run.costUsd]),
      [
        ["running", null, null],
        ["unknown", 21, 0.125],
        ["unknown", 10, null],
        ["unknown", null, null],
      ],
    );
    assert.ok(usage?.runs[0]?.startedAt instanceof Date);
    assert.deepEqual(split?.facts.parts, [{ number: 1, issue: 13, done: false }]);
  });

  it("filters by what the asker may see, and finds a finished issue by its number", async () => {
    assert.equal((await both({ repos: seen("octo-org/gadgets") })).issueTotal, 1);
    assert.equal((await both({ repos: seen() })).issueTotal, 0);
    const one = { repo: "Octo-Org/Widgets", number: 16 };
    const done = await both({ repos: null, threadKey: "octo-org/widgets#16", issue: one });
    assert.equal(done.issues.length, 2, "the same name on two code hosts");
    const there = await both({ repos: null, issue: { ...one, forge: "other" } });
    assert.deepEqual(
      there.issues.map(({ facts }) => facts.forge),
      ["other"],
    );
    assert.equal((await both({ repos: seen("octo-org/gadgets"), issue: one })).issueTotal, 0);
    const upper = { defaultForge: "main", list: [{ forge: "MAIN", slug: "octo-org/widgets" }] };
    assert.equal((await both({ repos: upper, issue: one })).issueTotal, 0);
    const mine = await both({ repos: seen("Octo-Org/Widgets"), issue: one });
    assert.deepEqual(
      mine.issues.map(({ facts }) => facts.forge),
      ["main"],
      "the same name on another code host is another repository",
    );
  });

  it("is enough for the report to a website, and each view has only its own repositories", async () => {
    const minimal = await readFile(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");
    const config = `${minimal.replace("repos:\n", "repos:\n  octo-org/gadgets: {}\n")}
website:
  push:
    url: https://status.example.com/snapshot
    readers:
      - { accounts: ["1001"], repos: all }
      - { accounts: ["1002"], repos: [octo-org/gadgets] }
`;
    let sent = "";
    const { context, err } = testContext({
      env: {
        [ENV_READ_DATABASE_URL]: "reader-url",
        [ENV_WEBSITE_PUSH_SECRET]: "invented-test-secret-with-more-than-32-characters",
      },
      files: { readText: () => Promise.resolve(config), listFiles: () => Promise.resolve([]) },
      connectDb: () => ({
        query: reader.query.bind(reader),
        transaction: reader.transaction.bind(reader),
        retry: reader.retry.bind(reader),
        close: () => Promise.resolve(),
      }),
      fetch: (_, init) => {
        sent = init.body ?? "";
        return Promise.resolve({
          ...{ status: 200, headers: { forEach: () => undefined } },
          text: () => Promise.resolve(""),
        });
      },
    });
    const none = { positionals: {}, flags: {}, help: false };
    assert.equal(await publishStatusCommand.run(context, none), 0, err());
    const parsed = parseEnvelope(sent);
    assert.ok(parsed.ok);
    const repos = parsed.envelope.views.map(({ snapshot }) => [
      ...new Set(snapshot.issues.entries.map(({ repository }) => repository)),
    ]);
    assert.deepEqual(
      repos.map((all) => all.toSorted()),
      [["octo-org/gadgets", "octo-org/widgets"], ["octo-org/gadgets"]],
    );
    assert.ok(!sent.includes(SECRET));
  });

  it("shows the reader no text, no person and no branch", async () => {
    const { rows } = await reader.query<{ all: string }>(
      "SELECT to_jsonb(b)::text AS all FROM build_item b",
    );
    assert.equal(rows.length, 8);
    assert.ok(rows.every((row) => !row.all.includes(SECRET)));
    // Only that there is a saved build, not what is in it.
    const saved = await reader.query("SELECT 1 FROM build_item WHERE result <> 'true'::jsonb");
    assert.equal(saved.rows.length, 0);
    for (const column of [
      "plan",
      "ruling",
      "branch",
      "marker",
      "opted_by",
      "result_facts",
      "build_base",
      "text_hash",
    ]) {
      await assert.rejects(reader.query(`SELECT ${column} FROM build_item`), { code: "42703" });
    }
  });
});
