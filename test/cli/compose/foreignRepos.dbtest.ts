import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { foreignRepos, foreignReposReader } from "../../../src/cli/compose/foreignRepos.js";
import { parseConfig } from "../../../src/config/parse.js";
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

describe("the repositories an instance leaves in the queue", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE repo_ownership, repo_name");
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
  const read = foreignReposReader(scratchDb(), {
    ...{ config, instanceId: "one" },
    leaseKeyOf: ({ slug }) => {
      const id = IDS[slug];
      return id === undefined ? null : `${HOST}#id:${id}`;
    },
    instanceOf,
  });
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
    const leases = ["1", "2"].map((id) => ({ repoId: `${HOST}#id:${id}`, instanceId: "one" }));
    const leaseKeyOf = ({ slug }: { readonly slug: string }): string | null =>
      slug === "octo-org/Widgets" ? `${HOST}#id:1` : null;
    assert.deepEqual(
      foreignRepos({ config, instanceId: "one", leaseKeyOf, instanceOf }, leases, []),
      ["octo-org/elsewhere", "octo-org/tools"],
    );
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
});
