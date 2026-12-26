import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { readFrom } from "../../src/util/readFrom.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { FakeClock } from "../fakes/clock.js";
import { testContext } from "./support.js";

const HEADER = "2031-03-04T12:00:00.000Z # hail transcript run=x\n";
const MINUTE = 60_000;

describe("hail runs and hail log against Postgres", () => {
  let scratch: TestDb;
  let dir: string;
  before(async () => {
    scratch = await openTestDb();
    dir = await mkdtemp(path.join(tmpdir(), "hail-log-"));
  });
  after(async () => {
    await scratch.close();
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE job, agent_run");
  });

  /** Runs a command; `onSleep` acts at each pause of `--follow`. */
  const hail = async (argv: readonly string[], onSleep?: () => Promise<void>) => {
    const clock = new FakeClock();
    if (onSleep !== undefined) clock.sleep = onSleep;
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl() },
      ...{ clock, connectDb, readFrom },
    });
    const code = await runCli([...argv, "--schema", scratch.schema], context);
    return { code, out: out(), err: err(), lines: out().trimEnd().split("\n") };
  };

  /** Stores a run that started `startedMs` ago; a run without an end has a claimed job unless `orphan`. */
  const run = async (
    id: string,
    pr: number,
    startedMs: number,
    columns: Readonly<Record<string, string | number | null>> = {},
    orphan = false,
  ): Promise<void> => {
    const at = (ms: number) => new Date(Date.now() - ms).toISOString();
    const running = columns["finished_at"] === undefined;
    const job = await scratch.db.query<{ id: string }>(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_at)
       VALUES ('run.fix', $1, $1, $2, $3) RETURNING id::text`,
      [
        id,
        running && !orphan ? "claimed" : "queued",
        running && !orphan ? at(startedMs + 1) : null,
      ],
    );
    const row: Record<string, string | number | boolean | null> = {
      ...{ id, job_id: job.rows[0]?.id ?? "", thread_key: `octo-org/widgets#${String(pr)}` },
      ...{ shadow: false, role: "fix", runner: "alpha", host: "host-a", started_at: at(startedMs) },
      ...{ state: running ? "running" : "exited", ...columns },
    };
    const names = Object.keys(row);
    await scratch.db.query(
      `INSERT INTO agent_run (${names.join(", ")})
       VALUES (${names.map((_, index) => `$${String(index + 1)}`).join(", ")})`,
      Object.values(row),
    );
  };
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

  it("lists running runs first and tells a waiting agent from a silent one", async () => {
    const done = { finished_at: ago(MINUTE), ended: "silent", failure: "failed" };
    await run("aaaaaaaa-1", 1, 11 * MINUTE + 500, done);
    await run("bbbbbbbb-1", 2, 20 * MINUTE, {
      ...{ tool: "bash", tool_since: ago(12 * MINUTE + 500), last_activity_at: ago(5_000) },
    });
    const silent = { last_activity_at: ago(9 * MINUTE + 500), idle_limit_ms: 600_000 };
    await run("cccccccc-1", 3, 30 * MINUTE, silent);
    await run("dddddddd-1", 4, 40 * MINUTE, {}, true);
    const { code, lines } = await hail(["runs"]);
    assert.equal(code, EXIT_OK);
    assert.equal(lines.length, 4);
    assert.match(
      lines[0] ?? "",
      /^bbbbbbbb +octo-org\/widgets#2 +fix +alpha .* running bash for 12 min$/u,
    );
    assert.match(lines[1] ?? "", /^cccccccc .* no sign for 9 min, is ended after 10 min$/u);
    assert.match(lines[2] ?? "", /^dddddddd .* its worker is gone/u);
    assert.match(lines[3] ?? "", /^aaaaaaaa .* ended after 10 min: silent \(failed\)$/u);
  });

  it("lists the runs of one pull request, by its name or its number", async () => {
    await run("aaaaaaaa-1", 7, MINUTE);
    await run("bbbbbbbb-1", 77, MINUTE);
    for (const of of ["7", "Octo-Org/Widgets#7"]) {
      const listed = JSON.parse((await hail(["runs", of, "--json"])).out) as { id: string }[];
      assert.deepEqual(
        listed.map(({ id }) => id),
        ["aaaaaaaa-1"],
        of,
      );
    }
    assert.equal((await hail(["runs", "8"])).out, "no agent run\n");
    assert.equal((await hail(["runs", "--limit", "0"])).code, EXIT_USAGE);
  });

  it("prints the end of a log without control characters", async () => {
    const file = path.join(dir, "one.log");
    await writeFile(file, `${HEADER}t say one\nt say \u001b[2Jtwo\tx\nt say half`);
    await run("aaaaaaaa-1", 7, MINUTE, { transcript_path: file });
    const { code, out, err } = await hail(["log", "7", "--lines", "1"]);
    assert.equal(code, EXIT_OK);
    assert.equal(out, "t say ?[2Jtwo\tx\n", "an unfinished line waits for its end");
    assert.match(err, /\(2 earlier line\(s\) not shown/u);
    assert.equal((await hail(["log", "aaaaaaaa"])).lines.length, 3);
  });

  it("follows a log until its end line, and a killed run until its worker is gone", async () => {
    const file = path.join(dir, "two.log");
    await writeFile(file, `${HEADER}t say ha`);
    await run("aaaaaaaa-1", 7, MINUTE, { transcript_path: file });
    const rest = ["lf\n", "t tool bash\n", "t # end ok=true\n"];
    const followed = await hail(["log", "7", "--follow"], () =>
      appendFile(file, rest.shift() ?? ""),
    );
    assert.deepEqual(followed.lines.slice(1), ["t say half", "t tool bash", "t # end ok=true"]);

    await writeFile(file, HEADER);
    let looks = 0;
    const killed = await hail(["log", "7", "--follow"], async () => {
      looks += 1;
      await scratch.db.query("UPDATE job SET state = 'queued', claimed_at = NULL");
    });
    assert.deepEqual([killed.code, looks], [EXIT_OK, 10]);
  });

  it("says where a log is that it cannot show, and prints no other file", async () => {
    await run("aaaaaaaa-1", 1, MINUTE, { host: "host-b", transcript_path: "/logs/x.log" });
    await run("bbbbbbbb-1", 2, MINUTE, { transcript_path: path.join(dir, "gone.log") });
    await run("cccccccc-1", 3, MINUTE);
    const other = path.join(dir, "other.txt");
    await writeFile(other, "private\n");
    await run("dddddddd-1", 4, MINUTE, { transcript_path: other });
    const why: Readonly<Record<string, RegExp>> = {
      1: /on the host host-b: \/logs\/x\.log/u,
      2: /not there; cleanup\.transcripts/u,
      3: /kept no log/u,
      4: /not the log of an agent run/u,
      5: /no agent run for/u,
    };
    for (const [pr, reason] of Object.entries(why)) {
      const { code, out, err } = await hail(["log", pr]);
      assert.deepEqual([code, out], [EXIT_FAILURE, ""], pr);
      assert.match(err, reason);
    }
  });
});
