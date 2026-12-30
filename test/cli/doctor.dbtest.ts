import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { judgeStuck } from "../../src/cli/doctor.js";
import {
  eventVia,
  readLastEvents,
  readPausedRoles,
  stuckEntriesOf,
} from "../../src/cli/doctorRead.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { readStatus } from "../../src/core/statusRead.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";

/** The newest delivery per repository and delivery kind. */
describe("readLastEvents", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  it("keeps the newest delivery and says how it arrived", async () => {
    await scratch.db.query(
      `INSERT INTO delivery (delivery_guid, event, repo, received_at) VALUES
        ('poll:old', 'poll', 'octo-org/widgets', now() - interval '2 hours'),
        ('source:poll:middle', 'pull_request', 'octo-org/widgets', now() - interval '30 minutes'),
        ('wh-new', 'pull_request', 'Octo-Org/widgets', now() - interval '1 hour'),
        ('poll:only', 'poll', 'octo-org/other', now())`,
    );
    const found = await readLastEvents(scratch.db, ["octo-org/widgets", "octo-org/other"]);
    assert.equal(found.get("octo-org/widgets")?.length, 2);
    assert.equal(
      found.get("octo-org/widgets")?.find((row) => row.via === "webhook")?.via,
      "webhook",
    );
    assert.equal(found.get("octo-org/other")?.find((row) => row.via === "poll")?.via, "poll");
    for (const [repo, event, id, via] of [
      ["octo-org/widgets", "pull_request", "source:poll:middle", "poll"],
      ["octo-org/widgets", "pull_request", "wh-new", "webhook"],
      ["octo-org/other", "poll", "poll:only", "poll"],
    ] as const) {
      assert.equal(eventVia(event, id), via);
      assert.ok(found.get(repo)?.some((row) => row.via === via));
    }
    assert.equal(found.has("octo-org/missing"), false);
  });

  it("names a role only when every one of its agents is paused now", async () => {
    const roles = new Map([
      ["review", new Set(["one", "two"])],
      ["fix", new Set(["one"])],
    ]);
    const pause = (scope: string, id: string, until: string) =>
      scratch.db.query(
        `INSERT INTO breaker (scope, scope_id, reason, opened_at, until)
         VALUES ($1, $2, 'usage-limit', now(), now() + $3::interval)`,
        [scope, id, until],
      );
    assert.deepEqual(await readPausedRoles(scratch.db, roles), []);
    await pause("runner", "one", "1 hour");
    await pause("runner", "two", "-1 hour");
    assert.deepEqual(await readPausedRoles(scratch.db, roles), ["fix"]);
    await pause("global", "", "1 hour");
    assert.deepEqual(await readPausedRoles(scratch.db, roles), ["review", "fix"]);
  });

  it("names what stands still, and nothing that waits in the line", async () => {
    const put = (
      issue: number,
      state: string,
      reason: string,
      repo = "octo-org/widgets",
      id = "4711",
    ) =>
      scratch.db.query(
        `INSERT INTO build_item (forge, repo_id, repo, issue, state, reason, updated_at)
         VALUES ('main', $5, $1, $2, $3, $4, now() - interval '3 days')`,
        [repo, issue, state, reason, id],
      );
    await put(1, "waiting", "build-opted-in");
    await put(2, "building", "build-building");
    await put(3, "open", "build-open");
    await put(4, "question", "build-question");
    await put(5, "building", "build-building", "octo-org/other", "4712");
    // Its next look has been due for two days, and nobody took it.
    await put(6, "waiting", "build-opted-in");
    await scratch.db.query(
      `INSERT INTO job (kind, thread_key, dedupe_key, state, available_at)
       VALUES ('run.build-look', 'issue:main@4711#6', 'look-6', 'queued', now() - interval '2 days')`,
    );
    // Two pull requests: a step that no worker takes up, and one that is being worked on.
    // An issue that is being worked on does not stand still either.
    await put(7, "building", "build-building", "octo-org/widgets", "4713");
    const threads = new PgThreadStore(scratch.db, { fence: unfenced("no owner in this test") });
    for (const number of [21, 22])
      await threads.ensure(`octo-org/widgets#${String(number)}`, "octo-org/widgets", number);
    await scratch.db.query(
      `INSERT INTO opt_in (thread_key, shadow, opted_in_at) SELECT thread_key, false, now() - interval '3 days' FROM thread`,
    );
    await scratch.db.query(
      `INSERT INTO job (kind, thread_key, dedupe_key, state, available_at, lease_token, claimed_at, heartbeat_at) VALUES
        ('run.internal-review', 'octo-org/widgets#21', 'r-21', 'queued', now() - interval '2 days', NULL, NULL, NULL),
        ('run.internal-review', 'octo-org/widgets#22', 'r-22', 'claimed', now() - interval '2 days', 'w-1', now() - interval '2 days', now()),
        ('run.build-look', 'issue:main@4713#7', 'look-7', 'claimed', now() - interval '2 days', 'w-2', now() - interval '2 days', now())`,
    );
    const effects = {
      ...{ terminal: "notice", merge: "merge", fixPush: "push" },
      ...{ onRefused: "refused", line: "line", shadowFlag: "shadow" },
    };
    const list = await readStatus(scratch.db, { repos: null }, effects);
    const entries = stuckEntriesOf(list, (repo) => repo === "octo-org/widgets");
    const check = judgeStuck(entries, 24 * 3_600_000, list.readAt);
    assert.equal(check?.level, "problem");
    assert.deepEqual(
      check.about.map(({ value }) => value),
      ["issue:main@4711#2", "issue:main@4711#6", "octo-org/widgets#21"],
    );
  });
});
