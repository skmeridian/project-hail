import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { ownershipWriteFence } from "../../../src/core/ownershipFence.js";
import { PgJobStore } from "../../../src/core/queue.js";
import { runTick } from "../../../src/core/tick.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { PrRef, PullRequest } from "../../../src/forge/types.js";
import {
  UNSEEN_AFTER_SECONDS,
  UNSEEN_PER_RUN,
  createUnseenTask,
  takeUnseen,
} from "../../../src/pipeline/poll/index.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const WIDGETS = { forgeId: "main", slug: "octo-org/widgets" };
const GADGETS = { forgeId: "second", slug: "octo-org/gadgets" };

/** What the code host answers for each `slug#number`; anything else is open. */
type Answers = Readonly<Record<string, "closed" | "merged" | Error>>;

describe("the look for closings nobody saw", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE thread, job, delivery CASCADE");
  });

  const thread = (
    key: string,
    hoursSilent: number,
    extra: { repoId?: string; closed?: boolean } = {},
  ) => {
    const [, repo, pr, forge] = /^(.+)#(\d+)(?:@(.+))?$/u.exec(key) ?? [];
    return scratch.db.query(
      `INSERT INTO thread (thread_key, repo, pr, forge, repo_id, updated_at, closed_at)
       VALUES ($1, $2, $3, $4, $5, now() - make_interval(hours => $6), CASE WHEN $7 THEN now() END)`,
      [
        key,
        repo ?? "",
        Number(pr),
        forge ?? "",
        extra.repoId ?? null,
        hoursSilent,
        extra.closed ?? false,
      ],
    );
  };
  const run = async (answers: Answers = {}, id = "11") => {
    const asked: string[] = [];
    const task = createUnseenTask({
      repos: [WIDGETS, GADGETS],
      take: (repos) => takeUnseen(scratch.db, repos, "main", UNSEEN_AFTER_SECONDS),
      getPr: (ref: PrRef) => {
        const name = `${ref.repo.slug}#${String(ref.number)}`;
        asked.push(name);
        const answer = answers[name] ?? "open";
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve({ ref, state: answer, headSha: "a".repeat(40) } as PullRequest);
      },
      stableId: () => Promise.resolve(id),
      jobs: new PgJobStore(scratch.db, {
        fence: ownershipWriteFence(() => null),
        onExhausted: () => [],
      }),
      defaultForgeId: "main",
    });
    const log = new MemoryLogger();
    const report = await runTick([task], { clock: new FakeClock(), log, capabilities: new Set() });
    return { asked, report, counts: report.tasks[0]?.counts };
  };
  const jobs = async () =>
    (await scratch.db.query("SELECT kind, thread_key FROM job ORDER BY id")).rows;
  /** Lets a day pass for every thread. */
  const nextDay = () =>
    scratch.db.query(
      "UPDATE thread SET updated_at = updated_at - interval '25 hours', checked_at = checked_at - interval '25 hours'",
    );

  it("asks only about open pull requests of served repositories that were silent for a day", async () => {
    await thread("octo-org/widgets#1", 30);
    await thread("octo-org/widgets#2", 23);
    await thread("octo-org/widgets#3", 30, { closed: true });
    await thread("octo-org/other#4", 30);
    await thread("octo-org/gadgets#5@second", 40);
    // The same name on another code host is another repository.
    await thread("octo-org/gadgets#6", 40);
    const { asked } = await run();
    assert.deepEqual(asked, ["octo-org/gadgets#5", "octo-org/widgets#1"]);
    assert.deepEqual(await jobs(), []);
    assert.deepEqual((await run()).asked, [], "not again on the same day");
    await nextDay();
    assert.equal((await run()).asked.length, 3);
  });

  it("queues the closing of one that was closed or merged, and again when that was lost", async () => {
    await thread("octo-org/widgets#1", 30);
    await thread("octo-org/widgets#2", 30, { repoId: "11" });
    const answers = { "octo-org/widgets#1": "closed", "octo-org/widgets#2": "merged" } as const;
    assert.deepEqual((await run(answers)).counts, { asked: 2, closed: 2, unknown: 0 });
    const expected = [
      { kind: "pr.closed", thread_key: "octo-org/widgets#1" },
      { kind: "pr.closed", thread_key: "octo-org/widgets#2" },
    ];
    assert.deepEqual(await jobs(), expected);
    await scratch.db.query("DELETE FROM job");
    await nextDay();
    await run(answers);
    assert.deepEqual(await jobs(), expected);
  });

  it("changes nothing for one that is gone, unreadable, or under a name that changed hands", async () => {
    await thread("octo-org/widgets#1", 50);
    await thread("octo-org/widgets#2", 40, { repoId: "99" });
    await thread("octo-org/widgets#3", 30);
    const { asked, counts, report } = await run({
      "octo-org/widgets#1": new HostError("not_found", "Not Found"),
      "octo-org/widgets#2": "closed",
    });
    assert.ok(report.ok, "a pull request that is gone does not fail every tick from now on");
    assert.deepEqual(asked, ["octo-org/widgets#1", "octo-org/widgets#3"]);
    assert.deepEqual(counts, { asked: 3, closed: 0, unknown: 2 });
    assert.deepEqual(await jobs(), []);
  });

  it("leaves a code host alone once it says not now, and goes on with the others", async () => {
    for (const number of [1, 2, 3]) await thread(`octo-org/widgets#${String(number)}`, 60 - number);
    await thread("octo-org/gadgets#5@second", 30);
    const limit = new RateLimited("slow down", "primary", new Date());
    const { asked } = await run({ "octo-org/widgets#1": limit, "octo-org/gadgets#5": "closed" });
    assert.deepEqual(asked, ["octo-org/widgets#1", "octo-org/gadgets#5"]);
    assert.equal((await jobs()).length, 1);
  });

  it("asks about a bounded number, and two runs at once never about the same one", async () => {
    const total = 2 * UNSEEN_PER_RUN + 5;
    for (let n = 1; n <= total; n += 1) await thread(`octo-org/widgets#${String(n)}`, 30);
    const runs = await Promise.all([run(), run()]);
    const asked = runs.flatMap((one) => one.asked);
    assert.ok(runs.every((one) => one.asked.length <= UNSEEN_PER_RUN));
    assert.equal(new Set(asked).size, asked.length);
    const rest = await run();
    assert.equal(new Set([...asked, ...rest.asked]).size, asked.length + rest.asked.length);
  });
});
