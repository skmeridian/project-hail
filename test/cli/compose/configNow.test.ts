import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { followConfig } from "../../../src/cli/compose/configNow.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { servesRepo } from "../../../src/cli/compose/serve.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Queryable } from "../../../src/core/db.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";

const FILE = { kind: "file", path: "hail.yaml", chosenBy: "option" } as const;
const listing = (...slugs: string[]) =>
  minimal({ repos: Object.fromEntries(slugs.map((slug) => [slug, {}])) });

/** A followed file whose text a test changes; null cannot be read. */
function followed(first: object) {
  const file: { text: string | null; reads: number } = { text: JSON.stringify(first), reads: 0 };
  const log = new MemoryLogger();
  const files = {
    readText: () => {
      file.reads += 1;
      return file.text === null
        ? Promise.reject(new Error("an invented read failure"))
        : Promise.resolve(file.text);
    },
  };
  const current = followConfig(parseConfig(first), { origin: FILE, files }, log);
  return { file, current, said: () => log.events.map(({ name, fields }) => [name, fields]) };
}

describe("a configuration file that changes while hail serve runs", () => {
  /** Nothing is known by id here. */
  const db: Queryable = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
  const added = { forgeId: "main", slug: "octo-org/gadgets", id: "12" };

  it("a repository added to it is served at its next delivery", async () => {
    const { file, current, said } = followed(listing("octo-org/widgets"));
    const serves = servesRepo(current, db);
    assert.equal(await serves(added), false);
    file.text = JSON.stringify(listing("octo-org/widgets", "octo-org/gadgets"));
    assert.equal(await serves(added), true);
    assert.equal(await serves({ ...added, slug: "octo-org/gears" }), false);
    assert.deepEqual(said(), [["config.reread", { repos: 2 }]]);
  });

  it("while it cannot be used, a repository nobody knows is an error and not a no", async () => {
    const { file, current, said } = followed(listing("octo-org/widgets"));
    const serves = servesRepo(current, db);
    for (const [text, reason] of [
      [null, "unreadable"],
      ["version: 1\nno_such_section: invented-value", "invalid"],
    ] as const) {
      file.text = text;
      for (let time = 0; time < 2; time += 1)
        await assert.rejects(Promise.resolve(serves(added)), ComposeError);
      assert.deepEqual(said().at(-1), ["config.reread-failed.warn", { reason }]);
      assert.equal(await serves({ ...added, slug: "octo-org/widgets" }), true, "still served");
    }
    assert.equal(said().length, 2, "each text is reported once");
    file.text = JSON.stringify(listing("octo-org/widgets", "octo-org/gadgets"));
    assert.equal(await serves(added), true, "a repaired file counts at once");
  });

  it("many deliveries at once share one read, and a known repository needs none", async () => {
    const { file, current } = followed(listing("octo-org/widgets"));
    const serves = servesRepo(current, db);
    assert.equal(await serves({ ...added, slug: "octo-org/widgets" }), true);
    assert.equal(file.reads, 0);
    const answers = await Promise.all(Array.from({ length: 100 }, async () => await serves(added)));
    assert.ok(answers.every((answer) => !answer));
    assert.equal(file.reads, 1);
    const parsed = await current.reread();
    assert.equal(await current.reread(), parsed, "the same text is not parsed again");
  });

  it("does not take over another default forge, which is part of every thread's key", async () => {
    const { file, current } = followed(listing("octo-org/widgets"));
    const forge = (listing()["forges"] as Record<string, object>)["main"];
    file.text = JSON.stringify({
      ...listing("octo-org/gadgets"),
      default_forge: "other",
      forges: { main: forge, other: forge },
    });
    await assert.rejects(current.reread(), /default-forge-changed/u);
    assert.deepEqual(Object.keys(current.known().repos), ["octo-org/widgets"]);
  });

  it("asks no file when the configuration came from the environment", async () => {
    const config = parseConfig(listing("octo-org/widgets"));
    const files = { readText: () => assert.fail("no file is read") };
    const origin = { kind: "env", name: "HAIL_CONFIG", encoding: "yaml" } as const;
    assert.equal(
      await followConfig(config, { origin, files }, new MemoryLogger()).reread(),
      config,
    );
  });
});
