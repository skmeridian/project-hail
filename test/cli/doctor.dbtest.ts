import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { eventVia, readLastEvents, readPausedRoles } from "../../src/cli/doctorRead.js";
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
});
