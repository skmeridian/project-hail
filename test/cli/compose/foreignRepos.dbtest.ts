import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { foreignRepos, foreignReposReader } from "../../../src/cli/compose/foreignRepos.js";
import { parseConfig } from "../../../src/config/parse.js";
import { createRepoOwnershipStore } from "../../../src/core/ownershipPg.js";
import { agreeToRepoId } from "../../../src/core/repoAgreements.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

const HOST = "https://forge.example";
const IDS: Readonly<Record<string, string>> = { "octo-org/Widgets": "1", "octo-org/tools": "2" };
const config = parseConfig(
  minimal({
    routing: {
      instance_id: "one",
      owned_repos: ["octo-org/Widgets", "octo-org/tools", "octo-org/off"],
    },
    repos: {
      "octo-org/Widgets": {},
      "octo-org/tools": { mode: "shadow" },
      "octo-org/off": { mode: "off" },
      "octo-org/elsewhere": {},
    },
  }),
);

/** Only the configured code host is known here. */
const instanceOf = (forgeId: string): string | null =>
  forgeId === config.default_forge ? HOST : null;

/** What the file of worker `w1` gave up since it started. */
const given = new Set<string>();

describe("the repositories an instance leaves in the queue", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE repo_ownership, repo_name, runtime_config");
    given.clear();
  });

  const lease = (id: string, instance: string, ends = "1 hour", host = HOST): Promise<unknown> =>
    scratch.db.query(
      `INSERT INTO repo_ownership (repo_id, instance_id, claimed_at, expires_at)
       VALUES ($1, $2, now() - interval '2 hours', now() + $3::interval)`,
      [`${host}#id:${id}`, instance, ends],
    );
  const named = (id: string, repo: string, forge = ""): Promise<unknown> =>
    scratch.db.query(
      "INSERT INTO repo_name (forge, repo_id, repo, held) VALUES ($1, $2, $3, true)",
      [forge, id, repo],
    );
  const input = {
    ...{ config, instanceId: "one", workerId: "w1", ttlMs: 500, instanceOf },
    gaveUp: ({ slug }: { readonly slug: string }) => given.has(slug),
    leaseKeyOf: ({ slug }: { readonly slug: string }) => {
      const id = IDS[slug];
      return id === undefined ? null : `${HOST}#id:${id}`;
    },
  };
  const read = foreignReposReader(scratchDb(), input);
  /** The database exists only once `before` ran. */
  function scratchDb(): Pick<TestDb["db"], "query"> {
    return { query: (text, params) => scratch.db.query(text, params) };
  }

  it("leaves one it serves without holding its lease, and one routed to another instance", async () => {
    assert.deepEqual(await read(), ["octo-org/elsewhere", "octo-org/tools", "octo-org/widgets"]);
    await lease("1", "one");
    await lease("2", "two");
    assert.deepEqual(await read(), ["octo-org/elsewhere", "octo-org/tools"]);
    await scratch.db.query("UPDATE repo_ownership SET instance_id = 'one'");
    assert.deepEqual(await read(), ["octo-org/elsewhere"]);
    await scratch.db.query("UPDATE repo_ownership SET expires_at = now() - interval '1 second'");
    assert.deepEqual(
      await read(),
      ["octo-org/elsewhere", "octo-org/tools", "octo-org/widgets"],
      "a lease that ran out holds nothing",
    );
  });

  it("leaves one it does not list or has switched off only while another instance holds it", async () => {
    await lease("1", "one");
    await lease("2", "one");
    await named("3", "octo-org/off");
    await named("4", "octo-org/unlisted", "forge-b");
    await named("5", "octo-org/nobody");
    assert.deepEqual(await read(), ["octo-org/elsewhere"], "their jobs end as ignored");
    await lease("3", "two");
    await lease("4", "two");
    await lease("5", "two", "-1 second");
    assert.deepEqual(await read(), [
      "octo-org/elsewhere",
      "octo-org/off",
      "octo-org/unlisted@forge-b",
    ]);
  });

  it("leaves one whose name is held, because it has no lease key then", () => {
    const leases = ["1", "2"].map((id) => ({
      repoId: `${HOST}#id:${id}`,
      mine: true,
      elsewhere: false,
    }));
    const leaseKeyOf = ({ slug }: { readonly slug: string }): string | null =>
      slug === "octo-org/Widgets" ? `${HOST}#id:1` : null;
    assert.deepEqual(foreignRepos({ ...input, leaseKeyOf }, leases, []), [
      "octo-org/elsewhere",
      "octo-org/tools",
    ]);
  });

  it("keeps one it holds although another code host uses the same id", async () => {
    await lease("1", "one");
    await lease("2", "one");
    await named("1", "octo-org/widgets");
    await lease("1", "two", "1 hour", "https://other.example");
    assert.deepEqual(await read(), ["octo-org/elsewhere"]);
  });

  it("still claims for one that is switched off when the same id is held on another code host", async () => {
    await lease("1", "one");
    await lease("2", "one");
    await named("3", "octo-org/off");
    await lease("3", "two", "1 hour", "https://other.example");
    assert.deepEqual(await read(), ["octo-org/elsewhere"]);
    await lease("3", "two");
    assert.deepEqual(await read(), ["octo-org/elsewhere", "octo-org/off"]);
  });

  describe("while another worker of its own instance has another file", () => {
    const share = (worker: string, id: string, ending = false): Promise<unknown> =>
      createRepoOwnershipStore(scratch.db, worker).claim(`${HOST}#id:${id}`, "one", 60_000, {
        ending,
      });
    const leave = (worker: string, id: string): Promise<unknown> =>
      createRepoOwnershipStore(scratch.db, worker).release(`${HOST}#id:${id}`, "one");
    /** Everything but the two repositories that `w1` serves by itself. */
    const others = async (): Promise<string[]> =>
      (await read()).filter((key) => key !== "octo-org/elsewhere");
    beforeEach(async () => {
      for (const id of Object.values(IDS)) await share("w1", id);
    });

    it("leaves one that only the other lists, also before a pull request there is known", async () => {
      assert.ok(await agreeToRepoId(scratch.db, "main:octo-org/theirs", `${HOST}#id:7`, "w2"));
      await share("w2", "7");
      assert.deepEqual(await others(), ["octo-org/theirs"]);
      await leave("w2", "7");
      assert.deepEqual(await others(), ["octo-org/theirs"], "it may only be restarting");
      await scratch.db.query(
        "UPDATE repo_ownership SET claimed_at = claimed_at - interval '1 s', expires_at = expires_at - interval '1 s'",
      );
      for (const id of Object.values(IDS)) await share("w1", id);
      assert.deepEqual(await others(), [], "nothing waits for ever");
    });

    it("leaves one its file gave up until the other gives it up too, and then neither waits", async () => {
      await agreeToRepoId(scratch.db, "main:octo-org/tools", `${HOST}#id:2`, "w1");
      await share("w2", "2");
      assert.deepEqual(await others(), [], "both serve it");
      given.add("octo-org/tools");
      await share("w1", "2", true);
      assert.deepEqual(await others(), ["octo-org/tools"]);
      await share("w2", "2", true);
      assert.deepEqual(await others(), []);
      const second = foreignReposReader(scratchDb(), { ...input, workerId: "w2" });
      assert.ok(!(await second()).includes("octo-org/tools"));
      const third = foreignReposReader(scratchDb(), { ...input, workerId: "w3" });
      assert.ok(
        (await third()).includes("octo-org/tools"),
        "one without a share leaves it to them",
      );
    });

    it("does not wait for a worker that was killed while it only ended the repository", async () => {
      /** Makes every lease and share older, as if that much time had passed. */
      const pass = (seconds: number): Promise<unknown> =>
        scratch.db.query(
          `UPDATE repo_ownership
              SET claimed_at = claimed_at - $1::int * interval '1 s',
                  expires_at = expires_at - $1::int * interval '1 s',
                  holders = (SELECT jsonb_object_agg(key, value || jsonb_build_object('until',
                               (value ->> 'until')::timestamptz - $1::int * interval '1 s'))
                             FROM jsonb_each(holders))`,
          [seconds],
        );
      const seenBy = async (workerId: string): Promise<boolean> =>
        (await foreignReposReader(scratchDb(), { ...input, workerId })()).includes(
          "octo-org/tools",
        );
      await agreeToRepoId(scratch.db, "main:octo-org/tools", `${HOST}#id:2`, "w1");
      await share("w2", "2", true);
      assert.ok(!(await others()).includes("octo-org/tools"), "w1 goes on serving it");
      given.add("octo-org/tools");
      assert.ok(await seenBy("w3"), "w1 serves it, whatever became of w2");
      await leave("w1", "2");
      assert.ok(await seenBy("w3"), "nobody knows yet that w2 is dead");
      await pass(61);
      assert.ok(!(await seenBy("w3")), "its share ran out, and so does the wait");
    });
  });
});
