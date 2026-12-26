import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { agreeToRepoId, heldRepoId } from "../../src/core/repoAgreements.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { testContext } from "./support.js";

const NAME = "main:octo-org/widgets";
const lease = (id: string): string => `https://forge.example#id:${id}`;

describe("hail repo against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE runtime_config, runtime_config_audit");
  });

  const hail = async (argv: string[], user: Record<string, string> = { USER: "alice" }) => {
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl(), ...user },
      connectDb,
    });
    const code = await runCli(["repo", ...argv, "--schema", scratch.schema], context);
    return { code, text: out() + err() };
  };
  const agree = (id: string) => agreeToRepoId(scratch.db, NAME, lease(id), "worker:one");
  const changes = async () =>
    (await new PgRuntimeConfigStore(scratch.db).audit()).map(({ actor, newValue }) => [
      actor,
      newValue,
    ]);

  it("agrees to the first repository of a name and holds the next, one audit row per change", async () => {
    assert.match((await hail(["list"])).text, /no worker has read a repository yet/u);
    const first = await Promise.all([agree("11"), agree("22")]);
    assert.deepEqual([...first].sort(), [false, true], "two workers at once agree to one");
    await scratch.db.query("TRUNCATE runtime_config, runtime_config_audit");

    assert.equal(await agree("11"), true);
    assert.equal(await agree("11"), true);
    assert.equal((await hail(["list"])).text, `${NAME}  id 11 at https://forge.example\n`);
    assert.equal(await agree("22"), false);
    assert.equal(await agree("22"), false);
    assert.deepEqual(await changes(), [
      ["worker:one", { agreed: lease("11"), seen: lease("22") }],
      ["worker:one", { agreed: lease("11") }],
    ]);
  });

  it("shows a held name, and serves the other repository once it is confirmed by its id", async () => {
    await agree("11");
    await agree("22");
    const { text } = await hail(["list"]);
    assert.match(text, /^main:octo-org\/widgets {2}id 11 at /u);
    assert.match(text, /HELD: .* id 22 at https:\/\/forge\.example\./u);
    assert.match(text, /hail repo confirm main:octo-org\/widgets 22\n/u);

    const other = await hail(["confirm", NAME, "33"]);
    assert.equal(other.code, EXIT_FAILURE);
    assert.match(other.text, /"33" is not the id that was last seen there/u);
    assert.equal(await agree("22"), false);

    assert.equal((await hail(["confirm", "main:Octo-Org/Widgets", "22"])).code, EXIT_OK);
    assert.equal(await agree("22"), true);
    assert.equal(await agree("11"), false, "the former repository is the stranger now");
    assert.deepEqual((await changes())[1], ["cli:alice", { agreed: lease("22") }]);
  });

  it("ends the hold when the name is back, and confirms nothing that is not held", async () => {
    await agree("11");
    await agree("22");
    assert.equal(await agree("11"), true);
    assert.ok(!(await hail(["list"])).text.includes("HELD"));
    for (const name of [NAME, "main:octo-org/gadgets"]) {
      const { code, text } = await hail(["confirm", name, "22"]);
      assert.equal(code, EXIT_FAILURE);
      assert.match(text, /nothing is held at/u);
    }
  });

  it("holds a name whose stored value makes no sense", async () => {
    await scratch.db.query("INSERT INTO runtime_config (key, value) VALUES ($1, '\"11\"')", [
      `repository.id:${NAME}`,
    ]);
    assert.equal(await agree("11"), false);
    assert.match((await hail(["list"])).text, /an id that cannot be read\n {2}HELD/u);
    assert.equal((await hail(["confirm", NAME, "11"])).code, EXIT_OK);
    assert.equal(await agree("11"), true);
  });

  it("is the only way to change what was agreed: a plain setting write is refused", async () => {
    await agree("11");
    await agree("22");
    const store = new PgRuntimeConfigStore(scratch.db);
    const key = `repository.id:${NAME}`;
    const before = await changes();
    await assert.rejects(store.set(key, { agreed: lease("22") }, "cli:bob"), /hail repo confirm/u);
    await assert.rejects(store.clear(key, "cli:bob"), /hail repo confirm/u);
    assert.deepEqual(await changes(), before);
    assert.equal(await agree("22"), false, "still held");
  });

  it("says for which repository a name is held, until it is confirmed", async () => {
    assert.equal(await heldRepoId(scratch.db, NAME), null, "never read");
    await agree("11");
    assert.equal(await heldRepoId(scratch.db, NAME), null, "agreed");
    await agree("22");
    assert.equal(await heldRepoId(scratch.db, NAME), "22");
    await hail(["confirm", NAME, "22"]);
    assert.equal(await heldRepoId(scratch.db, NAME), null);
  });

  it("needs a repository with its forge, and somebody who confirms", async () => {
    assert.equal((await hail(["confirm", "octo-org/widgets", "22"])).code, EXIT_USAGE);
    assert.equal((await hail(["confirm", NAME, "22"], {})).code, EXIT_USAGE);
  });
});
