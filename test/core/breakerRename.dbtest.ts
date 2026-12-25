// The pause of a repository through renames, against the migrated schema.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { createBreakerStore } from "../../src/core/breakerStore.js";
import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { readBreakers } from "../../src/runners/breakers.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const OLD = "octo-org/gadgets";
const NEW = "octo-org/widgets";
const NOW = new Date("2031-03-04T12:00:00Z");

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE thread, repo_name, breaker, breaker_audit");
});

const breakers = () =>
  createBreakerStore(
    {
      query: (text, values) => testDb.db.query(text, values as readonly SqlParam[] | undefined),
    },
    () => NOW,
  );

/** A pull request is seen; `on` is the code host, empty for the default one. */
const see = (repo: string, pr: number, id: string | undefined, on = "") =>
  new PgThreadStore(testDb.db, { fence: unfenced("rename tests without an owner") }).ensure(
    keyOf(repo, pr, on),
    repo,
    pr,
    id,
  );
const keyOf = (repo: string, pr: number, on = "") =>
  `${repo}#${String(pr)}${on === "" ? "" : `@${on}`}`;

/** Pauses the repository of pull request `pr`, which is known as `repo#pr` to whoever opens the pause. */
const pause = (repo: string, pr = 1, reason = "manual", until: Date | null = null, on = "") =>
  breakers().open({
    scope: "repo",
    threadKey: keyOf(repo, pr, on),
    scopeId: repo,
    reason,
    until,
    nextProbeAt: null,
    detail: {},
  });

/** A pause by name alone, as versions before migration 115 stored them. */
const pauseByName = (repo: string, reason = "manual", until: Date | null = null) =>
  testDb.db.query(
    "INSERT INTO breaker (scope, scope_id, reason, opened_at, until) VALUES ('repo', $1, $2, $3, $4)",
    [repo, reason, NOW, until],
  );

/** Why agent work on a pull request is paused, read the way assignment reads it. */
const pausedBy = async (repo: string, pr: number, on = ""): Promise<string[]> =>
  (await readBreakers(breakers(), { threadKey: keyOf(repo, pr, on), repo }, NOW)).map(
    (breaker) => breaker.reason,
  );
const listed = async (): Promise<string[]> =>
  (await breakers().listOpen(NOW)).map((breaker) => `${breaker.scopeId} ${breaker.reason}`).sort();

describe("the pause of a renamed repository", () => {
  it("stays, under the new name, and is closed there", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"], "a job that still has the old names");
    assert.deepEqual(await listed(), [`${NEW} manual`]);
    assert.equal(await breakers().close("repo", NEW, "alice"), true);
    assert.deepEqual(await pausedBy(NEW, 1), []);
  });

  it("stays when a new pull request is the first thing seen", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await see(NEW, 2, "A");
    assert.deepEqual(await pausedBy(NEW, 2), ["manual"]);
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"], "a pull request not seen since");
  });

  it("does not reach another repository that took the old name, which cannot lift it", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await see(OLD, 2, "B");
    assert.deepEqual(await pausedBy(OLD, 2), []);
    assert.equal(await breakers().close("repo", OLD, "alice"), false);
    assert.deepEqual(await listed(), ["id:A manual"]);
    await pause(OLD, 2, "other");
    assert.deepEqual(await pausedBy(OLD, 2), ["other"]);
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
    assert.deepEqual(await listed(), [`${OLD} other`, `${NEW} manual`]);
  });

  it("can be closed by its id while the repository has no known name", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await see(OLD, 2, "B");
    assert.equal(await breakers().close("repo", "id:A", "alice"), true);
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), []);
  });

  it("stays with its repository when two swap names", async () => {
    await see(OLD, 1, "A");
    await see(NEW, 2, "B");
    await pause(OLD, 1, "of A");
    await pause(NEW, 2, "of B");
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["of A"]);
    assert.deepEqual(await pausedBy(NEW, 2), ["of B"], "not seen under its new name yet");
    await see(OLD, 2, "B");
    assert.deepEqual(await pausedBy(OLD, 2), ["of B"]);
    assert.deepEqual(await listed(), [`${OLD} of B`, `${NEW} of A`]);
  });

  it("stays through several renames and back", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    for (const name of [NEW, "octo-org/sprockets", OLD]) {
      await see(name, 1, "A");
      assert.deepEqual(await listed(), [`${name} manual`]);
      assert.deepEqual(await pausedBy(name, 1), ["manual"]);
    }
  });

  for (const [first, second, kept] of [
    [null, new Date("2031-03-05T12:00:00Z"), "first"],
    [new Date("2031-03-05T12:00:00Z"), null, "second"],
  ] as const) {
    it(`leaves neither of two pauses under a lost name, and keeps the longer: ${kept}`, async () => {
      await see(OLD, 1, "A");
      await pause(OLD, 1, "first", first);
      await see(OLD, 2, "B");
      await pauseByName(NEW, "second", second);
      await see(NEW, 1, "A");
      assert.deepEqual(await listed(), ["id:A first", `${NEW} second`]);
      assert.deepEqual((await pausedBy(NEW, 1)).sort(), ["first", "second"]);
      await see(NEW, 3, "C");
      assert.deepEqual(await pausedBy(NEW, 3), []);
      assert.equal(await breakers().close("repo", NEW, "alice"), false);
      assert.deepEqual(await listed(), [`id:A ${kept}`]);
    });
  }

  it("applies when several workers see the rename at once", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await Promise.all([1, 2, 3, 4, 5, 6].map((pr) => see(NEW, pr, "A")));
    assert.deepEqual(await listed(), [`${NEW} manual`]);
    assert.deepEqual(await pausedBy(NEW, 4), ["manual"]);
  });
});

describe("a pause opened by a job that still has the old name", () => {
  it("lands on its own repository, under the new name", async () => {
    await see(OLD, 1, "A");
    await see(NEW, 1, "A");
    await pause(OLD);
    assert.deepEqual(await listed(), [`${NEW} manual`]);
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
    await see(OLD, 2, "B");
    assert.deepEqual(await pausedBy(OLD, 2), []);
  });

  it("lands there too when only another pull request showed the rename", async () => {
    await see(OLD, 1, "A");
    await see(NEW, 2, "A");
    await pause(OLD);
    assert.deepEqual(await listed(), [`${NEW} manual`]);
  });

  it("is listed under the id when another repository has the name", async () => {
    await see(OLD, 1, "A");
    await see(OLD, 2, "B");
    await pause(OLD);
    assert.deepEqual(await listed(), ["id:A manual"]);
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"]);
    assert.deepEqual(await pausedBy(OLD, 2), []);
  });

  it("is not opened a second time beside one listed elsewhere", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await testDb.db.query("UPDATE breaker SET scope_id = 'id:A'");
    const rest = { reason: "other", until: null, nextProbeAt: null, detail: {} };
    const again = { ...rest, scope: "repo", threadKey: keyOf(OLD, 1), scopeId: OLD } as const;
    assert.equal(await breakers().openIfAbsent(again, NOW), false);
    assert.deepEqual(await listed(), ["id:A manual"]);
  });

  it("is refused, and nothing is paused, when nobody knows the pull request", async () => {
    await assert.rejects(pause(OLD), /thread of the repository is not known/);
    assert.deepEqual(await listed(), []);
  });

  it("never stays under the old name, whichever of the two comes first", async () => {
    for (let round = 0; round < 15; round += 1) {
      await testDb.db.query("TRUNCATE thread, repo_name, breaker, breaker_audit");
      await see(OLD, 1, "A");
      await Promise.all([pause(OLD), see(NEW, 2, "A")]);
      assert.deepEqual(await listed(), [`${NEW} manual`]);
    }
  });

  it("pauses only its own repository when two code hosts have the name", async () => {
    await see(OLD, 1, "A");
    await see(OLD, 1, "A", "second");
    await pause(OLD, 1, "manual", null, "second");
    assert.deepEqual(await pausedBy(OLD, 1), []);
    await pause(OLD, 1, "other");
    assert.deepEqual(await pausedBy(OLD, 1), ["other"]);
    assert.deepEqual(await pausedBy(OLD, 1, "second"), ["manual"]);
  });
});

describe("a pause without a repository id", () => {
  /** As a version before migration 115 left it. */
  const forget = () => testDb.db.query("UPDATE breaker SET forge = NULL, repo_id = NULL");

  it("keeps pausing by name, and goes with the repository when that is renamed", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await forget();
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"]);
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
    await see(OLD, 2, "B");
    assert.deepEqual(await pausedBy(OLD, 2), []);
  });

  it("stays with the repository that had the name when another takes it", async () => {
    await see(OLD, 1, "A");
    await pause(OLD);
    await forget();
    await see(OLD, 2, "B");
    assert.deepEqual(await pausedBy(OLD, 2), []);
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"]);
  });

  it("follows a repository paused before any of its pull requests was seen", async () => {
    await pauseByName(OLD);
    await see(OLD, 1, "A");
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"]);
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
  });

  it("follows a repository whose id was learned later", async () => {
    await see(OLD, 1, undefined);
    await pause(OLD);
    await see(OLD, 1, "A");
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
  });

  it("applies by name on a code host that reports no id", async () => {
    await see(OLD, 1, undefined);
    await pause(OLD);
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"]);
    assert.deepEqual(await pausedBy(NEW, 1), []);
  });

  it("pauses the same name on two code hosts, and still both after one is renamed", async () => {
    await see(OLD, 1, "A");
    await see(OLD, 1, "A", "second");
    await pauseByName(OLD);
    assert.deepEqual(await pausedBy(OLD, 1), ["manual"]);
    assert.deepEqual(await pausedBy(OLD, 1, "second"), ["manual"]);
    await see(NEW, 1, "A");
    assert.deepEqual(await pausedBy(NEW, 1), ["manual"]);
    assert.deepEqual(await pausedBy(OLD, 1, "second"), ["manual"]);
  });
});

describe("migration 115 on an existing database", () => {
  it("learns the names from the threads, so an old pause survives the first rename", async () => {
    await see(OLD, 1, "A");
    await see(NEW, 2, "A");
    await see(OLD, 3, "B");
    await pause(NEW, 2);
    await testDb.db.query("UPDATE breaker SET forge = NULL, repo_id = NULL");
    const before = await testDb.db.query("SELECT * FROM repo_name ORDER BY repo_id");
    await testDb.db.query("TRUNCATE repo_name");
    await testDb.db.query(await readFile(join("migrations", "115_breaker_repo_id.sql"), "utf8"));
    assert.deepEqual(
      (await testDb.db.query("SELECT * FROM repo_name ORDER BY repo_id")).rows,
      before.rows,
    );
    assert.deepEqual(await pausedBy(NEW, 2), ["manual"]);
    await see("octo-org/sprockets", 2, "A");
    assert.deepEqual(await pausedBy("octo-org/sprockets", 2), ["manual"]);
  });
});
