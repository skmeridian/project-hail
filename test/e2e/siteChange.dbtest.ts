import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { systemClock } from "../../src/cli/compose/runtime.js";
import { EXIT_OK, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import type { Db } from "../../src/core/db.js";
import { parseSiteTree, SITE_TREE_KEY } from "../../src/core/siteTree.js";
import type { JsonValue } from "../../src/core/types/json.js";
import type { FetchFn } from "../../src/forge/transport.js";
import { signMessage } from "../../src/web/changeMessage.js";
import type { ChangeEntry } from "../../src/web/changeMessage.js";
import { readerSql } from "../cli/readerSql.js";
import { testContext } from "../cli/support.js";
import { testDatabaseUrl } from "../core/support/testDb.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { insertChange, storedChangeState, storeWith } from "../web/support/sqliteSiteStore.js";
import { Loop } from "./support/loop.js";

const ORIGIN = "https://status.example.invalid";
const pair = generateKeyPairSync("ed25519");
const PRIVATE = `ed25519-private:${pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64url")}`;
const PUBLIC = `ed25519-public:${pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url")}`;

/**
 * A change goes from the website's own store over the answer to a report into
 * the database, is judged by the scheduled run, reaches the next piece of
 * work, and the website hears of it. The website is the real program in this
 * process; only the way over the network is short-cut.
 */
describe("a change on the website, from its store to the work and back", () => {
  const id = randomBytes(5).toString("hex");
  const [reader, publisher, views, login] = [
    ...[`hail_reader_${id}`, `hail_publisher_${id}`, `hail_read_${id}`, `publish_${id}`],
  ] as [string, string, string, string];
  const store = storeWith({ HAIL_WEBSITE_CHANGES: "on" });
  let loop: Loop;
  before(async () => {
    loop = await Loop.start("shadow", 1, {
      website: {
        push: { url: `${ORIGIN}/snapshot`, readers: [{ accounts: ["101"], repos: "all" }] },
        changes: { enabled: true, public_keys: [PUBLIC], accounts: ["101"] },
      },
    });
    const { db } = loop.db;
    await db.query(await readerSql(reader, publisher, views));
    await db.query(`CREATE ROLE ${login} LOGIN PASSWORD '${id}' IN ROLE ${publisher}`);
  });
  after(async () => {
    await loop.db.db.query(
      `DROP SCHEMA ${views} CASCADE; DROP SCHEMA ${views}_site CASCADE; DROP ROLE ${login}; DROP ROLE ${publisher}; DROP ROLE ${reader}`,
    );
    await loop.close();
  });

  /** `hail publish-status` with the login of the publisher, straight into the website. */
  const publish = async (): Promise<string> => {
    const own = new URL(testDatabaseUrl());
    [own.username, own.password] = [login, id];
    const fetch: FetchFn = async (url, { method, headers, body }) => {
      const response = await store.fetch(new Request(url, { method, headers, body: body ?? null }));
      const text = await response.text();
      return {
        status: response.status,
        headers: {
          forEach: (each) => {
            response.headers.forEach(each);
          },
        },
        text: () => Promise.resolve(text),
      };
    };
    // The schemas have names of this test run, because the whole server shares them.
    const named = (db: Db): Db => ({
      ...db,
      close: () => db.close(),
      query: (sql, params) => db.query(sql.replaceAll("hail_site.", `${views}_site.`), params),
      transaction: db.transaction.bind(db),
    });
    const { context, out, err } = testContext({
      ...{ clock: systemClock, fetch },
      env: {
        ...{ HAIL_READ_DATABASE_URL: own.href, HAIL_CONFIG_FILE: loop.configFile },
        HAIL_WEBSITE_PUSH_SECRET: "an invented push secret for local tests only",
      },
      files: new FakeConfigFiles({ [loop.configFile]: await readFile(loop.configFile, "utf8") }),
      connectDb: (options) => named(connectDb({ ...options, schema: views })),
    });
    assert.equal(await runCli(["publish-status"], context), EXIT_OK, err());
    return out();
  };
  const ask = (account: string, revision: number, set: readonly ChangeEntry[]): string => {
    const at = new Date();
    const message = { schema: 1, site: ORIGIN, id: randomUUID(), account, at, revision, set };
    const raw = JSON.stringify(message);
    const signature = signMessage(PRIVATE, raw);
    insertChange(store, { id: message.id, account, at: at.getTime(), raw, signature });
    return message.id;
  };
  const tree = async () => {
    const { rows } = await loop.db.db.query<{ readonly value: JsonValue }>(
      "SELECT value FROM runtime_config WHERE key = $1",
      [SITE_TREE_KEY],
    );
    return parseSiteTree(rows[0]?.value ?? null);
  };

  it("is followed when the person may, and turned down when not", async () => {
    const change = { repo: null, path: "roles.review.agents", value: ["other"], until: null };
    const [good, stranger] = [ask("101", 0, [change]), ask("666", 0, [change])];
    assert.match(await publish(), /2 new changes from the website/u);
    assert.deepEqual(await tree(), { state: "none" }, "bringing a change applies nothing");

    const ticked = await loop.hail("tick");
    assert.equal(ticked.code, 0, ticked.text);
    const now = await tree();
    assert.ok(now.state === "tree", ticked.text);
    assert.equal(now.tree.revision, 1);
    assert.deepEqual(
      now.tree.changes.map(({ path, value, by }) => [path, value, by]),
      [["roles.review.agents", ["other"], "101"]],
    );

    // Hail has read these: the next report tells the website, and takes nothing twice.
    assert.match(await publish(), /^0 new changes/mu);
    assert.equal(storedChangeState(store, good), "applied");
    assert.equal(storedChangeState(store, stranger), "refused");

    await loop.poll();
    const worked = await loop.hail("worker", "--mode", "drain", "--capabilities", "agent");
    const { rows } = await loop.db.db.query("SELECT runner FROM agent_run ORDER BY started_at");
    assert.deepEqual(rows[0], { runner: "other" }, await loop.trace(worked.text));
  });
});
