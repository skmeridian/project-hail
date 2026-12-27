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
    const file = { text: JSON.stringify(first), whileWaiting: (): void => undefined };
    const warned: string[] = [];
    const config = parseConfig(first);
    const log = new MemoryLogger();
    const configNow = followStops(
      config,
      {
        ...{ origin: FILE, files: { readText: () => Promise.resolve(file.text) } },
        clock: { sleep: () => Promise.resolve(file.whileWaiting()) },
      },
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
    const said = () => log.events.map(({ name, fields }) => [name, fields]);
    /** What the guard of the writes goes by, without reading the file again. */
    const modes = () => Object.values(configNow.known().repos).map(({ mode }) => mode);
    return { file, warned, said, decide, modes };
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

  it("a mode that is taken out of a valid file means shadow", async () => {
    const { file, decide } = deciding(shadow({ "octo-org/widgets": { mode: "live" } }));
    assert.equal(await decide(), "live");
    file.text = JSON.stringify(shadow({ "octo-org/widgets": {} }));
    assert.equal(await decide(), "shadow");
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

  it("goes on while the file cannot be used, and warns once that every repository is still served", async () => {
    const { file, warned, decide } = deciding(shadow({ "octo-org/widgets": { mode: "shadow" } }));
    file.text = "version: 1\nno_such_section: invented-value";
    assert.equal(await decide(), "shadow");
    assert.equal(await decide(), "shadow");
    assert.equal(warned.length, 1);
    assert.match(warned[0] ?? "", /every one is STILL SERVED as before, also one that you meant/u);
    assert.equal(warned[0]?.includes("invented-value"), false);
    file.text = JSON.stringify(shadow({ "octo-org/gadgets": {} }));
    assert.equal(await decide(), "dropped", "a repaired file counts at once");
  });

  describe("and cannot be used", () => {
    const LIVE = shadow({
      "octo-org/widgets": { mode: "live" },
      "octo-org/gadgets": { mode: "live" },
    });
    const GADGETS = { ...REPO, slug: "octo-org/gadgets" };
    /** A file with a mistake in it. */
    const broken = (repos: unknown) =>
      JSON.stringify({ ...LIVE, repos, no_such_section: "invented-value" });

    it("still stops what it says to stop, and keeps everything else", async () => {
      for (const [entry, mode, field] of [
        [{ mode: "off" }, "dropped", "off"],
        [{ enabled: false }, "dropped", "off"],
        [{ mode: "shadow" }, "shadow", "shadow"],
        [undefined, "dropped", "off"],
      ] as const) {
        const { file, warned, said, decide } = deciding(LIVE);
        file.text = broken({ "Octo-Org/Widgets": entry, "octo-org/gadgets": { mode: "live" } });
        assert.deepEqual([await decide(), await decide(GADGETS)], [mode, "live"]);
        const none = { off: [], shadow: [], handedOver: [] };
        assert.deepEqual(said(), [
          [
            "config.reread-failed.warn",
            { reason: "invalid", ...none, [field]: ["octo-org/widgets"] },
          ],
        ]);
        assert.equal(warned.length, 1);
        assert.match(warned[0] ?? "", /except for what the file stops: octo-org\/widgets: s/u);
        assert.match(warned[0] ?? "", /Every other repository is STILL SERVED as before/u);
      }
    });

    it("leaves a repository to another instance when `owned_repos` no longer names it", async () => {
      const text = (owned: unknown): string =>
        JSON.stringify({ ...LIVE, routing: { owned_repos: owned }, agents: "none" });
      const { file, warned, said, decide } = deciding(LIVE);
      file.text = text(["Octo-Org/Gadgets"]);
      const broken = [await decide(), await decide(GADGETS)];
      assert.deepEqual(said()[0]?.[1], {
        ...{ reason: "invalid", off: [], shadow: [], handedOver: ["octo-org/widgets"] },
      });
      assert.match(warned[0] ?? "", /octo-org\/widgets: left to another instance/u);
      const usable = deciding(LIVE);
      usable.file.text = JSON.stringify({
        ...LIVE,
        routing: { owned_repos: ["octo-org/gadgets"] },
      });
      assert.deepEqual([await usable.decide(), await usable.decide(GADGETS)], broken, "as usual");
      assert.deepEqual([broken, usable.warned], [["not-routed-here", "live"], []]);
      for (const none of ["octo-org/gadgets", [1], null]) {
        const { file: next, decide: ask } = deciding(LIVE);
        next.text = text(none);
        assert.equal(await ask(), "live", "no list of names is no stop");
      }
    });

    it("stops the only repository when its entry was deleted, which no valid file can say", async () => {
      for (const repos of [{}, null]) {
        const { file, decide } = deciding(shadow({ "octo-org/widgets": {} }));
        file.text = broken(repos);
        assert.equal(await decide(), "dropped", JSON.stringify(repos));
      }
    });

    it("takes the stops of a valid file too that needs a restart for its default forge", async () => {
      const { file, said, decide, modes } = deciding(LIVE);
      const { main } = LIVE["forges"] as { main: object };
      file.text = JSON.stringify({
        ...LIVE,
        ...{ default_forge: "other", forges: { main, other: main } },
        repos: { "octo-org/widgets": { mode: "shadow" }, "octo-org/gears": { mode: "live" } },
      });
      assert.deepEqual([await decide(), await decide(GADGETS)], ["shadow", "dropped"]);
      assert.deepEqual(modes(), ["shadow", "off"], "and nothing new");
      const taken = { off: ["octo-org/gadgets"], shadow: ["octo-org/widgets"], handedOver: [] };
      assert.deepEqual(said(), [
        ["config.reread-failed.warn", { reason: "default-forge-changed", ...taken }],
      ]);
    });

    it("never starts or loosens anything, and a second mistake takes no stop back", async () => {
      const { file, decide, modes } = deciding(LIVE);
      file.text = broken({
        "octo-org/widgets": { mode: "off" },
        "octo-org/gadgets": { mode: "shadow" },
      });
      assert.deepEqual([await decide(), await decide(GADGETS)], ["dropped", "shadow"]);
      file.text = broken({ "octo-org/widgets": { mode: "live" }, "octo-org/gadgets": {} });
      assert.deepEqual([await decide(), await decide(GADGETS)], ["dropped", "shadow"]);
      file.text = JSON.stringify(LIVE);
      assert.deepEqual([await decide(), await decide(GADGETS)], ["live", "live"], "repaired");
      assert.deepEqual(modes(), ["live", "live"]);
    });

    it("takes the strictest mode when a key is written twice, wherever it stands", async () => {
      const text = (...widgets: string[]): string =>
        `version: 1\nrepos:\n  octo-org/widgets:\n${widgets
          .map((line) => `    ${line}\n`)
          .join("")}  octo-org/gadgets: { mode: live }\n`;
      for (const [lines, mode] of [
        [["mode: live", "mode: off"], "dropped"],
        [["mode: off", "mode: live"], "dropped"],
        [["mode: shadow", "mode: live"], "shadow"],
        [["mode: shadow", "mode: off", "mode: live"], "dropped"],
        [["enabled: true", "enabled: false"], "dropped"],
        [["mode: live", "mode: live"], "live"],
      ] as const) {
        const { file, decide } = deciding(LIVE);
        file.text = text(...lines);
        assert.deepEqual([await decide(), await decide(GADGETS)], [mode, "live"], lines.join());
      }
    });

    it("counts two entries of one repository, and two lists of repositories, together", async () => {
      const [widgets, gadgets] = ["octo-org/widgets", "octo-org/gadgets"];
      for (const [text, seen] of [
        [
          `repos:\n  ${widgets}: { mode: live }\n  ${gadgets}: {}\n  ${widgets}: { mode: off }\n`,
          ["dropped", "live"],
        ],
        [`repos:\n  ${widgets}: { mode: shadow }\nrepos:\n  ${gadgets}: {}\n`, ["shadow", "live"]],
        [`repos:\n  ${gadgets}: {}\n  ${gadgets}: {}\n`, ["dropped", "live"]],
      ] as const) {
        const { file, decide } = deciding(LIVE);
        file.text = text;
        assert.deepEqual([await decide(), await decide(GADGETS)], seen, text);
      }
    });

    it("stops nothing when a key is written twice and the text is broken in another way too", async () => {
      const { file, decide } = deciding(LIVE);
      file.text = 'repos:\n  octo-org/widgets:\n    mode: live\n    mode: off\n    label: "hail';
      assert.equal(await decide(), "live");
    });

    it("stops nothing when it is no YAML, has no list, or names no mode or one nobody knows", async () => {
      for (const text of [
        'repos:\n  octo-org/widgets: { mode: "off',
        "",
        "version: 1",
        "repos: [octo-org/gadgets]",
        broken({ "octo-org/widgets": { mode: "of" }, "octo-org/gadgets": 7 }),
        broken({ "octo-org/widgets": {}, "octo-org/gadgets": {} }),
      ]) {
        const { file, warned, decide } = deciding(LIVE);
        file.text = text;
        assert.deepEqual([await decide(), await decide(GADGETS)], ["live", "live"], text);
        assert.match(warned[0] ?? "", /every one is STILL SERVED/u);
      }
    });

    it("is read a second time first, because an editor may be writing it", async () => {
      const { main } = LIVE["forges"] as { main: object };
      const short = { ...LIVE, repos: { "octo-org/gears": { mode: "live" } } };
      const moved = { ...short, default_forge: "other", forges: { main, other: main } };
      for (const text of ["version: 1\nrepos: {}\n", JSON.stringify(moved)]) {
        const { file, warned, decide } = deciding(LIVE);
        file.text = text;
        file.whileWaiting = () => void (file.text = JSON.stringify(LIVE));
        assert.equal(await decide(), "live", text);
        assert.deepEqual(warned, []);
      }
    });
  });
});
