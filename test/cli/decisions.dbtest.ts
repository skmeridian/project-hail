import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { FakeClock } from "../fakes/clock.js";
import { testContext } from "./support.js";

const REPO = "octo-org/widgets";
const NOW = "2031-03-04T12:00:00Z";
const [OLD, NEW] = ["1a".repeat(20), "2b".repeat(20)];

describe("hail decisions against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE job, thread, thread_wait, opt_in, shadow_decision");
  });

  const hail = async (...argv: string[]) => {
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl() },
      clock: new FakeClock(new Date(NOW)),
      connectDb,
    });
    const code = await runCli(["decisions", ...argv, "--schema", scratch.schema], context);
    return { code, out: out(), text: out() + err(), lines: out().trimEnd().split("\n") };
  };
  const json = async (...argv: string[]) =>
    JSON.parse((await hail("--json", ...argv)).text) as Record<string, unknown>[];
  const numbers = async (...argv: string[]) => (await json(...argv)).map((row) => row["number"]);

  /** A pull request Hail took up in shadow mode. */
  const thread = async (pr: number, over: { repo?: string; head?: string; at?: string } = {}) => {
    const repo = over.repo ?? REPO;
    const key = `${repo}#${String(pr)}`;
    const at = over.at ?? "2031-03-04T06:00:00Z";
    await scratch.db.query(
      "INSERT INTO thread (thread_key, repo, pr, head_sha, updated_at) VALUES ($1, $2, $3, $4, $5)",
      [key, repo, pr, over.head ?? NEW, at],
    );
    await scratch.db.query(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, true, $2)",
      [key, at],
    );
    return key;
  };
  const decide = (key: string, head: string, outcome: string, at: string, reason = "hold") => {
    const none = { review: null, external: null, resolvedByFix: 0, notice: null };
    const because = outcome === "would-merge" ? [] : [{ condition: "stop", reason }];
    return scratch.db.query(
      `INSERT INTO shadow_decision (thread_key, head_sha, commit_sha, outcome, detail, first_at, decided_at)
       VALUES ($1, $2, $2, $3, $4::jsonb, $5, $5)`,
      [key, head, outcome, JSON.stringify({ because, onlyIf: [], ...none }), at],
    );
  };
  const job = (key: string, state: string, reason: string | null = null, consent?: string) => {
    const outcome =
      reason === null
        ? null
        : {
            kind: "ignored",
            reason,
            ...(consent === undefined ? {} : { blockers: [{ id: "consent", detail: consent }] }),
          };
    return scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, available_at, outcome, finished_at)
       VALUES ('run.merge', $1, $1, $2, '2031-03-04T13:00:00Z', $3::jsonb, $4)`,
      [key, state, outcome === null ? null : JSON.stringify(outcome), reason === null ? null : NOW],
    );
  };

  it("shows one line per pull request with the decision at its current head, newest first", async () => {
    const twelve = await thread(12);
    await decide(twelve, OLD, "would-not-merge", "2031-03-04T11:00:00Z");
    await decide(twelve, NEW, "would-merge", "2031-03-04T10:00:00Z");
    await decide(await thread(11), NEW, "would-not-merge", "2031-03-04T11:30:00Z");
    const { code, lines } = await hail();
    assert.equal(code, EXIT_OK);
    assert.equal(lines.length, 3);
    assert.match(
      lines[0] ?? "",
      /^octo-org\/widgets#11 +2b2b2b2b2b2b +pushed head +would-not-merge +hold /u,
    );
    assert.match(
      lines[1] ?? "",
      /^octo-org\/widgets#12 +2b2b2b2b2b2b +pushed head +would-merge .* UTC$/u,
    );
    assert.match(lines[2] ?? "", /^2 pull request\(s\), 1 would-merge, /u);
    assert.deepEqual(await numbers("--outcome", "would-merge"), [12]);
  });

  it("shows a used-up budget once, and which pull requests wait for it", async () => {
    await job(await thread(2), "queued");
    await scratch.db.query("UPDATE job SET wait_reason = 'runners-paused'");
    await scratch.db.query(
      "INSERT INTO breaker (scope, scope_id, reason, opened_at, until) VALUES ('global', '', 'budget', '2031-03-04T09:00:00Z', '2031-03-05T00:00:00Z')",
    );
    try {
      const { lines } = await hail();
      assert.match(lines[0] ?? "", /next is run\.merge, agents are paused, looks again /u);
      const pauses = lines.filter((line) => line.startsWith("paused: "));
      assert.equal(pauses.length, 1);
      assert.match(pauses[0] ?? "", /global \(budget\) until 2031-03-05 00:00 UTC/u);
      const due = { kind: "job", job: "run.merge", at: "2031-03-04T13:00:00.000Z", paused: true };
      const { out, text } = await hail("--json", "--missing");
      assert.deepEqual((JSON.parse(out) as Record<string, unknown>[])[0]?.["due"], due);
      assert.match(text.slice(out.length), /^paused: global /mu, "beside the JSON, not in it");
    } finally {
      await scratch.db.query("TRUNCATE breaker");
    }
  });

  it("--missing: what has no decision at its head, with the job, the wait, the end or nothing", async () => {
    await decide(await thread(1), NEW, "would-merge", "2031-03-04T10:00:00Z");
    await job(await thread(2), "queued");
    const waits = await thread(3);
    await scratch.db.query(
      "INSERT INTO thread_wait (thread_key, head, reason, expires_at) VALUES ($1, $2, 'external-pending', $3)",
      [waits, NEW, "2031-03-05T07:00:00Z"],
    );
    await job(await thread(4), "done", "no-consent");
    await job(await thread(5), "done", "review-pass");
    const moved = await thread(6);
    await decide(moved, OLD, "would-not-merge", "2031-03-04T10:00:00Z");
    const rows = await json("--missing");
    const due: unknown = Object.fromEntries(rows.map((row) => [row["number"], row["due"]]));
    assert.deepEqual(due, {
      2: { kind: "job", job: "run.merge", at: "2031-03-04T13:00:00.000Z" },
      3: { kind: "wait", reason: "external-pending", until: "2031-03-05T07:00:00.000Z" },
      4: { kind: "ended", reason: "no-consent" },
      5: { kind: "nothing", lastJob: "run.merge" },
      6: { kind: "nothing", lastJob: null },
    });
    const { code, text } = await hail("--missing");
    assert.equal(code, EXIT_OK, "a stuck pull request is a finding, not a failed command");
    assert.match(
      text,
      /^6 pull request\(s\) \(5 found by the filter\), 1 would-merge, .*1 outdated, 0 with an unknown head, 4 without a decision, 2 stuck\n$/mu,
    );
    assert.match(
      text,
      /2b2b2b2b2b2b +- +outdated +NOTHING IS DUE .*; would-not-merge was for 1a1a1a1a1a1a/u,
    );
    assert.deepEqual(await numbers("--outcome", "would-not-merge"), [], "not of the current head");
  });

  it("names a listed bot whose opt-in does not count because of another account's commit", async () => {
    await job(await thread(7), "done", "no-consent", "foreign-commit");
    await job(await thread(8), "done", "no-consent", "not-opted-in");
    await job(await thread(9), "done", "no-consent");
    const rows = await json("--missing");
    const due: unknown = Object.fromEntries(rows.map((row) => [row["number"], row["due"]]));
    assert.deepEqual(due, {
      7: { kind: "ended", reason: "no-consent", detail: "foreign-commit" },
      8: { kind: "ended", reason: "no-consent", detail: "not-opted-in" },
      9: { kind: "ended", reason: "no-consent" },
    });
    const { text } = await hail("--missing");
    const line = (number: number) =>
      text.split("\n").find((row) => row.includes(`#${String(number)}`)) ?? "";
    assert.match(line(7), /listed bot/u);
    assert.match(line(7), /Take that commit out/u);
    assert.match(line(8), /left: no-consent/u);
    assert.doesNotMatch(line(8), /listed bot/u);
    assert.match(line(9), /left: no-consent/u);
    assert.doesNotMatch(line(9), /listed bot/u);
  });

  it("a wait that is over is no wait: the pull request is stuck, unless something else goes on", async () => {
    const wait = (key: string, reason: string, until: string) =>
      scratch.db.query(
        "INSERT INTO thread_wait (thread_key, head, reason, expires_at) VALUES ($1, $2, $3, $4)",
        [key, NEW, reason, until],
      );
    const [over, both, taken] = [await thread(1), await thread(2), await thread(3)];
    const [past, future] = ["2031-03-04T11:59:00Z", "2031-03-04T12:01:00Z"];
    for (const key of [over, both, taken]) await wait(key, "external-pending", past);
    await wait(both, "checks-pending", future);
    await job(taken, "queued");
    const due: unknown = Object.fromEntries(
      (await json()).map((row) => [row["number"], row["due"]]),
    );
    assert.deepEqual(due, {
      1: { kind: "overdue", reason: "external-pending", until: "2031-03-04T11:59:00.000Z" },
      2: { kind: "wait", reason: "checks-pending", until: "2031-03-04T12:01:00.000Z" },
      3: { kind: "job", job: "run.merge", at: "2031-03-04T13:00:00.000Z" },
    });
    const { text } = await hail();
    assert.match(text, /WAIT IS OVER since 2031-03-04 11:59 UTC: external-pending$/mu);
    assert.match(text, /, 1 stuck$/mu);
  });

  it("says that a job runs, and since when its worker is silent", async () => {
    const taken = (key: string, heartbeat: string) =>
      scratch.db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_at, heartbeat_at)
         VALUES ('run.fixer', $1, $1, 'claimed', '2031-03-04T11:50:00Z', $2)`,
        [key, heartbeat],
      );
    await taken(await thread(1), "2031-03-04T11:59:40Z");
    await taken(await thread(2), "2031-03-04T11:56:00Z");
    const { text } = await hail();
    assert.match(text, /#1 .*run\.fixer runs since 2031-03-04 11:50 UTC$/mu);
    assert.match(text, /#2 .*took run\.fixer at .* NO SIGN OF LIFE since 2031-03-04 11:56 UTC; /mu);
    assert.match(text, /, 0 stuck$/mu, "it is taken back by itself");
  });

  it("counts all pull requests, whatever a filter finds", async () => {
    await decide(await thread(1), NEW, "would-merge", "2031-03-04T10:00:00Z");
    await decide(await thread(2), OLD, "would-merge", "2031-03-04T10:00:00Z");
    await thread(3);
    const rest = "1 outdated, 0 with an unknown head, 1 without a decision, 2 stuck";
    for (const [filter, found] of [
      [["--outcome", "would-merge"], 1],
      [["--outcome", "undecided"], 0],
      [["--missing"], 2],
    ] as const) {
      const { lines } = await hail(...filter);
      const last = lines.at(-1) ?? "";
      assert.equal(lines.length, found + 1);
      assert.ok(
        last.startsWith(`3 pull request(s) (${String(found)} found by the filter), 1 w`),
        last,
      );
      assert.ok(last.endsWith(rest), last);
    }
    assert.match((await hail()).lines.at(-1) ?? "", /^3 pull request\(s\), /u);
  });

  it("a closed pull request left Hail, also when a job is still queued for it", async () => {
    const [decided, never] = [await thread(1), await thread(2)];
    await decide(decided, NEW, "would-merge", "2031-03-04T10:00:00Z");
    await job(never, "queued");
    await scratch.db.query("UPDATE thread SET closed_at = '2031-03-04T11:00:00Z'");
    const rows = await json();
    assert.deepEqual(
      rows.map(({ number, closedAt, due }) => [number, closedAt, due]),
      [
        [1, "2031-03-04T11:00:00.000Z", null],
        [2, "2031-03-04T11:00:00.000Z", { kind: "ended", reason: "closed" }],
      ],
    );
    const { text } = await hail();
    assert.match(text, /would-merge +2031-03-04 10:00 UTC, closed 2031-03-04 11:00 UTC$/mu);
    assert.match(text, /0 stuck$/mu);
  });

  it("says that the head is unknown, and counts such a decision under no outcome", async () => {
    const key = await thread(1);
    await decide(key, NEW, "would-merge", "2031-03-04T10:00:00Z");
    await scratch.db.query("UPDATE thread SET head_sha = NULL WHERE thread_key = $1", [key]);
    const { lines } = await hail();
    assert.match(lines[0] ?? "", /#1 +- +- +head unknown .*would-merge was for 2b2b2b2b2b2b/u);
    assert.match(lines[1] ?? "", /^1 pull request\(s\), 0 would-merge, .* 0 outdated, 1 with an/u);
    assert.deepEqual(await numbers("--outcome", "would-merge"), []);
    assert.deepEqual(await numbers("--missing"), [1]);
  });

  it("filters by repository in any letter case and by time", async () => {
    await decide(await thread(1), NEW, "would-merge", "2031-03-04T10:00:00Z");
    const other = await thread(2, { repo: "octo-org/gears", at: "2031-02-20T00:00:00Z" });
    await decide(other, NEW, "would-merge", "2031-02-20T00:00:00Z");
    await thread(3, { at: "2030-12-01T00:00:00Z" });
    assert.deepEqual(await numbers(), [1, 2], "the default is thirty days");
    assert.deepEqual(await numbers("--repo", "Octo-Org/Gears"), [2]);
    assert.deepEqual(await numbers("--since", "7d"), [1]);
    assert.deepEqual(await numbers("--since", "2030-11-30"), [1, 2, 3]);
  });

  it("shows the newest up to the limit, counts all, and says how many were left out", async () => {
    for (const pr of [1, 2, 3]) {
      await decide(await thread(pr), NEW, "would-merge", `2031-03-04T1${String(pr)}:00:00Z`);
    }
    const { lines } = await hail("--limit", "2");
    assert.match(lines[0] ?? "", /^octo-org\/widgets#3 /u);
    assert.match(lines[2] ?? "", /^1 older one\(s\) not shown/u);
    assert.match(lines[3] ?? "", /^3 pull request\(s\), 3 would-merge, /u);
    const { out } = await hail("--limit", "2", "--json");
    assert.equal((JSON.parse(out) as unknown[]).length, 2, "the note is not part of the JSON");
  });

  it("a pull request that only a live repository took up is not in the list", async () => {
    const key = await thread(1);
    await scratch.db.query("UPDATE opt_in SET shadow = false WHERE thread_key = $1", [key]);
    const { code, text } = await hail();
    assert.deepEqual([code, text.startsWith("0 pull request(s)")], [EXIT_OK, true]);
  });

  it("cleans every text for a terminal", async () => {
    const key = await thread(1, { repo: "octo-org/wid\u001b[2Jgets" });
    await decide(key, NEW, "would-not-merge", "2031-03-04T10:00:00Z", "ho\u202eld\r\nx");
    const { text } = await hail();
    assert.doesNotMatch(text.replaceAll("\n", ""), /\p{C}/u);
    assert.equal(text.split("\n").length, 3);
    const { out } = await hail("--json");
    assert.doesNotMatch(out.replaceAll("\n", ""), /[\p{C}\p{Zl}\p{Zp}]/u);
    const [row] = JSON.parse(out) as Record<string, unknown>[];
    assert.equal(row?.["repo"], "octo-org/wid\u001b[2Jgets", "a parser reads the same value");
  });

  it("fails only when the database cannot be read, and then says no more than the kind", async () => {
    const { context, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl() },
      connectDb,
    });
    const code = await runCli(["decisions", "--schema", "no_such_schema"], context);
    assert.equal(code, EXIT_FAILURE);
    assert.match(err(), /^hail: decisions failed \(/u);
  });
});
