import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { followConfig, followStops } from "../../../src/cli/compose/configNow.js";
import { ownershipOf } from "../../../src/cli/compose/handlerDeps.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { servesRepo } from "../../../src/cli/compose/serve.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Queryable } from "../../../src/core/db.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";

const FILE = { kind: "file", path: "hail.yaml", chosenBy: "option" } as const;
const listing = (...slugs: string[]) =>
  minimal({ repos: Object.fromEntries(slugs.map((slug) => [slug, {}])) });

/** The pause before a second read, over at once. */
const clock = { sleep: () => Promise.resolve() };

/** A followed file whose text a test changes; null cannot be read. */
function followed(first: object, sleep: () => Promise<void> = clock.sleep) {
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
  const current = followConfig(parseConfig(first), { origin: FILE, files, clock: { sleep } }, log);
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

  it("a half-written file that is valid takes nothing away", async () => {
    const whole = listing("octo-org/widgets", "octo-org/gadgets");
    const shadow = minimal({
      repos: { "octo-org/widgets": { mode: "shadow" }, "octo-org/gadgets": {} },
    });
    const routing = { instance_id: "one", owned_repos: ["octo-org/widgets"] };
    const elsewhere = { ...whole, routing };
    for (const half of [listing("octo-org/widgets"), shadow, elsewhere]) {
      let writeRest: () => void = () => undefined;
      const { file, current, said } = followed(whole, () => {
        writeRest();
        return Promise.resolve();
      });
      const before = current.known();
      file.text = JSON.stringify(half);
      writeRest = () => {
        file.text = JSON.stringify(whole);
      };
      const { repos } = await current.reread();
      assert.deepEqual(repos, before.repos);
      assert.deepEqual(said(), []);
      // The same text at the second read is what the person wrote.
      writeRest = () => undefined;
      file.text = JSON.stringify(half);
      assert.deepEqual((await current.reread()).repos, parseConfig(half).repos);
    }
  });

  it("a text that takes nothing away counts at once", async () => {
    const { file, current } = followed(listing("octo-org/widgets"), () =>
      assert.fail("nothing to wait for"),
    );
    file.text = JSON.stringify(listing("octo-org/widgets", "octo-org/gadgets"));
    assert.equal(Object.keys((await current.reread()).repos).length, 2);
  });

  it("asks no file when the configuration came from the environment", async () => {
    const config = parseConfig(listing("octo-org/widgets"));
    const files = { readText: () => assert.fail("no file is read") };
    const origin = { kind: "env", name: "HAIL_CONFIG", encoding: "yaml" } as const;
    assert.equal(
      await followConfig(config, { origin, files, clock }, new MemoryLogger()).reread(),
      config,
    );
  });
});

describe("a configuration file that changes while hail worker runs", () => {
  const REPO = { forgeId: "main", slug: "octo-org/widgets" };
  /** The decision before a job, over a file a test changes; the lease is held throughout. */
  function deciding(first: object) {
    const file: { text: string } = { text: JSON.stringify(first) };
    const warned: string[] = [];
    const config = parseConfig(first);
    const log = new MemoryLogger();
    const configNow = followStops(
      config,
      { origin: FILE, files: { readText: () => Promise.resolve(file.text) }, clock },
      { log, warn: (text) => warned.push(text) },
    );
    const owner = {
      ...{ repoId: "repo:11", instanceId: "hail-a", epoch: 3 },
      share: { process: "process-1", since: "then" },
      ...{ claimedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) },
    };
    const input = {
      ...{ config, configNow: configNow.reread, instanceId: "hail-a" },
      forges: { defaultForgeId: "main", ids: () => ["main"], get: () => assert.fail("not asked") },
      identities: { leaseKeyOf: () => "repo:11" },
      ownership: { owner: () => Promise.resolve(owner) },
    };
    const decide = async (repo = REPO) => {
      const decision = await ownershipOf(input, repo);
      return decision.allowed ? decision.mode : decision.reason;
    };
    return { file, warned, decide };
  }
  const shadow = (repos: object) => minimal({ repos });

  it("stops for a repository that was taken out or switched off, between two jobs", async () => {
    const first = shadow({ "octo-org/widgets": { mode: "shadow" } });
    const { file, decide } = deciding(first);
    assert.equal(await decide(), "shadow");
    file.text = JSON.stringify(shadow({ "octo-org/gadgets": { mode: "shadow" } }));
    assert.equal(await decide(), "dropped");
    file.text = JSON.stringify(shadow({ "octo-org/widgets": { mode: "off" } }));
    assert.equal(await decide(), "dropped");
    file.text = JSON.stringify(first);
    assert.equal(await decide(), "shadow");
  });

  it("a repository routed to another instance is that one's work, not a dropped one", async () => {
    const repos = { "octo-org/widgets": { mode: "shadow" }, "octo-org/gadgets": {} };
    const { file, decide } = deciding(shadow(repos));
    const routing = { instance_id: "hail-a", owned_repos: ["octo-org/gadgets"] };
    file.text = JSON.stringify(minimal({ repos, routing }));
    assert.equal(await decide(), "not-routed-here");
  });

  it("only ever stops: a new repository and a new mode wait for the next start", async () => {
    const { file, decide } = deciding(shadow({ "octo-org/widgets": { mode: "shadow" } }));
    file.text = JSON.stringify(shadow({ "octo-org/widgets": {}, "octo-org/gadgets": {} }));
    assert.equal(await decide(), "shadow", "not live");
    assert.equal(await decide({ ...REPO, slug: "octo-org/gadgets" }), "not-listed");
  });

  it("goes down from live to shadow at once, and back up to what it started with", async () => {
    const at = (mode: string) => JSON.stringify(shadow({ "octo-org/widgets": { mode } }));
    const { file, decide } = deciding(shadow({ "octo-org/widgets": { mode: "live" } }));
    const seen: string[] = [];
    for (const mode of ["live", "shadow", "off", "shadow", "live"]) {
      file.text = at(mode);
      seen.push(await decide());
    }
    assert.deepEqual(seen, ["live", "shadow", "dropped", "shadow", "live"]);
  });

  it("goes on while the file cannot be used, and warns once that a removed repository is still served", async () => {
    const { file, warned, decide } = deciding(shadow({ "octo-org/widgets": { mode: "shadow" } }));
    file.text = "version: 1\nno_such_section: invented-value";
    assert.equal(await decide(), "shadow");
    assert.equal(await decide(), "shadow");
    assert.equal(warned.length, 1);
    assert.match(
      warned[0] ?? "",
      /took out of the file, or set to off or shadow, in the same edit is STILL SERVED/u,
    );
    assert.equal(warned[0]?.includes("invented-value"), false);
    file.text = JSON.stringify(shadow({ "octo-org/gadgets": {} }));
    assert.equal(await decide(), "dropped", "a repaired file counts at once");
  });
});
