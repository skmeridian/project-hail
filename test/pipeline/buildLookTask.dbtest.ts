import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { ownershipWriteFence } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { runTick } from "../../src/core/tick.js";
import { createBuildLookTask, dueIssues, knownRepos } from "../../src/pipeline/buildLookTask.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

const WIDGETS = {
  ref: { forgeId: "main", slug: "octo-org/widgets" },
  repoId: "4711",
  maxOpenPrs: 2,
};
const GADGETS = {
  ref: { forgeId: "main", slug: "octo-org/gadgets" },
  repoId: "4712",
  maxOpenPrs: 2,
};

describe("the regular look at issues that wait", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE build_item, job, delivery CASCADE");
  });

  /** An issue; `tryIn` is the minutes until its next try. */
  const item = async (
    issue: number,
    state: string,
    more: {
      readonly repo?: string;
      readonly repoId?: string;
      readonly tryIn?: number;
      readonly held?: string;
      readonly answered?: boolean;
    } = {},
  ) => {
    const { repo = "octo-org/widgets", repoId = "4711", tryIn, held, answered } = more;
    await scratch.db.query(
      `INSERT INTO build_item (forge, repo_id, repo, issue, state, held, next_try_at,
                               accepted_comment_id, accepted_text_digest, branch, marker)
       VALUES ('main', $1, $2, $3, $4, $5, now() + make_interval(mins => $6), $7, $8, 'b', 'm')`,
      [
        ...[repoId, repo, issue, state, held ?? null, tryIn ?? null],
        ...(answered === true ? ["77", "d".repeat(64)] : [null, null]),
      ],
    );
  };
  it("asks only for pull requests that are being opened where building is off", async () => {
    await item(1, "waiting");
    await item(2, "ready", { tryIn: -1 });
    await item(3, "opening", { tryIn: -1 });
    await item(4, "opening");
    await item(5, "open", { tryIn: -1 });
    const off = [{ ...WIDGETS, endsOnly: true }];
    assert.deepEqual(
      (await dueIssues(scratch.db, off)).map(({ issue }) => issue).sort(),
      [3, 4, 5],
    );
    // A closed pull request that may be opened again, or an end that was not said yet.
    await item(6, "stopped", { tryIn: -1 });
    await item(7, "stopped", { tryIn: -1 });
    await scratch.db.query("UPDATE build_item SET branch = NULL, marker = NULL WHERE issue = 6");
    assert.deepEqual(
      (await dueIssues(scratch.db, off)).map(({ issue }) => issue).sort(),
      [3, 4, 5, 7],
    );
  });

  /** A look at an issue, finished so many minutes ago or in another state. */
  const look = async (issue: number, minutes: number | "queued" | "claimed", repoId = "4711") => {
    const key = `issue:main@${repoId}#${String(issue)}`;
    const state = typeof minutes === "number" ? "done" : minutes;
    await scratch.db.query(
      `INSERT INTO job (kind, thread_key, dedupe_key, payload, state, finished_at)
       VALUES ('run.build-look', $1, $1 || ':run.build-look', '{}', $2, now() - make_interval(mins => $3))`,
      [key, state, typeof minutes === "number" ? minutes : null],
    );
  };
  const due = async (repos = [WIDGETS, GADGETS]) =>
    (await dueIssues(scratch.db, repos)).map(({ issue }) => issue);

  it("asks for one issue per repository when the slot is free, the longest unseen first", async () => {
    await item(1, "waiting");
    await look(1, 5);
    await item(2, "waiting");
    await look(2, 50);
    await item(3, "waiting", { held: "by-person" });
    await item(4, "question");
    await item(5, "stopped");
    await item(6, "done");
    await item(7, "waiting", { tryIn: 30 });
    await item(8, "question", { repo: "Octo-Org/Gadgets", repoId: "4712", answered: true });
    assert.deepEqual(await due(), [8, 2]);
    assert.deepEqual(await due([WIDGETS]), [2]);
    assert.deepEqual(await due([]), []);
  });

  it("asks for nothing new while the slot is taken, the cap is reached or a look runs", async () => {
    await item(1, "waiting");
    await item(2, "ready");
    assert.deepEqual(await due(), [1]);
    await item(3, "open");
    assert.deepEqual(
      await due(),
      [2],
      "ready and open fill the two places; the ready one has its own",
    );
    await scratch.db.query("UPDATE build_item SET state = 'done' WHERE issue = 3");
    await item(4, "planning");
    await look(4, "claimed");
    assert.deepEqual(await due(), []);
    await scratch.db.query("DELETE FROM build_item WHERE issue = 4");
    await look(2, "queued");
    assert.deepEqual(await due(), []);
  });

  it("takes up an issue left in planning without a job, before anything else", async () => {
    await item(1, "waiting", { tryIn: -5 });
    await item(2, "planning");
    await look(2, 3);
    assert.deepEqual(await due(), [2, 1]);
  });

  it("finds an opening row as a leftover or when its retry is due", async () => {
    await item(21, "opening");
    assert.deepEqual(await due([WIDGETS]), [21]);
    await scratch.db.query("DELETE FROM build_item");
    await item(22, "opening", { tryIn: 10 });
    assert.deepEqual(await due([WIDGETS]), []);
    await scratch.db.query("DELETE FROM build_item");
    await item(23, "opening", { tryIn: -1 });
    assert.deepEqual(await due([WIDGETS]), [23]);
  });

  it("takes up a build whose job is gone, and a ready issue that waited for its place", async () => {
    const one = [{ ...WIDGETS, maxOpenPrs: 1 }];
    await item(1, "building");
    assert.deepEqual(await due(one), [1]);
    await look(1, "claimed");
    assert.deepEqual(await due(one), []);
    await scratch.db.query("DELETE FROM job");
    // A saved build waits for its pull request. It keeps the slot, and nothing is asked for.
    await scratch.db.query(
      `UPDATE build_item SET result = '{}', result_at = now() WHERE issue = 1`,
    );
    await item(2, "waiting");
    assert.deepEqual(await due(one), []);
    await scratch.db.query("DELETE FROM build_item WHERE issue = 1");
    await item(3, "ready");
    await look(3, 1);
    assert.deepEqual(await due(one), [3], "its own place does not close the door on it");
    await item(4, "open");
    assert.deepEqual(await due(one), []);
  });

  it("asks for every issue whose next try has come, whatever it waits for", async () => {
    await item(1, "waiting", { tryIn: -5 });
    await item(2, "ready", { tryIn: -5 });
    await item(3, "question", { tryIn: -5 });
    await item(4, "waiting", { tryIn: 5 });
    // A new label on it waits for the parts of its earlier split.
    await item(5, "stopped", { tryIn: -5 });
    await item(6, "stopped");
    assert.deepEqual(await due(), [1, 2, 3, 5]);
  });

  it("finds the issues of a renamed repository, and none of another one that took its name", async () => {
    await item(1, "waiting", { tryIn: -5, repo: "octo-org/old-name" });
    await item(2, "planning", { repo: "octo-org/old-name" });
    await item(3, "planning", { repoId: "4799" });
    assert.deepEqual(await due(), [2, 1]);
    const { known, unread } = await knownRepos([WIDGETS, GADGETS], ({ slug }) =>
      slug.endsWith("widgets") ? Promise.resolve("4711") : Promise.reject(new Error("no answer")),
    );
    assert.deepEqual([known.map(({ repoId }) => repoId), unread], [["4711"], 1]);
  });

  it("queues each look once, also when two runs meet", async () => {
    await item(1, "planning");
    const jobs = new PgJobStore(scratch.db, {
      ...{ fence: ownershipWriteFence(() => null), onExhausted: () => [] },
    });
    const task = createBuildLookTask({
      due: async () => ({ issues: await dueIssues(scratch.db, [WIDGETS]), unread: 0 }),
      ...{ jobs, defaultForgeId: "main" },
    });
    const run = (clock: FakeClock) =>
      runTick([task], {
        ...{ capabilities: new Set(), clock, log: new MemoryLogger() },
        signal: new AbortController().signal,
      });
    const clock = new FakeClock();
    const first = await run(clock);
    clock.advance(1000);
    await run(clock);
    assert.equal(first.tasks[0]?.counts?.["queued"], 1);
    const { rows } = await scratch.db.query<{ thread_key: string; payload: unknown }>(
      "SELECT thread_key, payload FROM job",
    );
    assert.deepEqual(rows, [
      {
        thread_key: "issue:main@4711#1",
        payload: { issue: 1, repoKey: "octo-org/widgets" },
      },
    ]);
  });
});
