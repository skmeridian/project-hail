import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { followConfig } from "../../../src/cli/compose/configNow.js";
import { layer, loadSiteConfig, siteRefusal } from "../../../src/cli/compose/siteConfig.js";
import { describeChanges } from "../../../src/cli/commands/configSite.js";
import type { SiteTreeRead, StoredSiteChange } from "../../../src/core/siteTree.js";
import { minimal } from "../../config/fixtures.js";
import { FakeConfigFiles } from "../../fakes/configFiles.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { testRuntime } from "../support.js";

const NOW = new Date("2031-01-02T12:00:00.000Z");
const FILE = { kind: "file", path: "hail.yaml", chosenBy: "option" } as const;
const file = (enabled = true, more: object = {}) =>
  minimal({ website: { changes: { enabled } }, ...more });
const change = (path: string, value: number | string, until: string | null = null) => ({
  ...{ repo: null, path, value, by: "1001", at: "2031-01-02T11:00:00.000Z", until },
});
const tree = (...changes: StoredSiteChange[]): SiteTreeRead => ({
  state: "tree",
  tree: { revision: 7, changes },
});
const fewer = change("build.attempts", 1);
const attempts = ({ config }: ReturnType<typeof layer>) => config.unlisted.build.attempts;

describe("the file with the changes from the website on top", () => {
  it("uses what fits, and says when the next change ends", () => {
    const ends = "2031-01-02T13:00:00.000Z";
    const used = layer(file(), tree(fewer, change("build.corrections", 0, ends)), NOW);
    assert.deepEqual([used.state, used.revision, attempts(used)], ["applied", 7, 1]);
    assert.equal(used.changesAt?.toISOString(), ends);
    const later = layer(file(), tree(change("build.attempts", 1, ends)), new Date(ends));
    assert.deepEqual([later.state, attempts(later)], ["file-only", 2]);
  });

  it("goes back to the file when one does not fit or nothing can be read", () => {
    const tooMany = layer(file(), tree(fewer, change("build.corrections", 5)), NOW);
    assert.deepEqual([tooMany.state, attempts(tooMany)], ["refused", 2]);
    assert.equal(layer(file(), { state: "unreadable" }, NOW).state, "refused");
    assert.equal(layer(file(), { state: "none" }, NOW).state, "file-only");
    assert.equal(layer(file(false), tree(fewer), NOW).state, "off");
  });

  it("logs no text that came over the network", () => {
    const refused = layer(file(), tree(change("odd\npath", "odd value")), NOW);
    assert.deepEqual(siteRefusal(refused), { revision: 7, reasons: ["path"], paths: [] });
  });

  it("asks no database where the file does not allow changes", async () => {
    const text = JSON.stringify(file(false));
    const files = new FakeConfigFiles({ "hail.yaml": text });
    // This runtime fails the test when a database is asked for.
    const { runtime } = testRuntime({ files });
    const { state } = await loadSiteConfig(runtime, { path: "hail.yaml" });
    assert.equal(state, "off");
  });

  it("needs the database where the file allows them", async () => {
    const files = new FakeConfigFiles({ "hail.yaml": JSON.stringify(file()) });
    const { runtime } = testRuntime({ files });
    await assert.rejects(loadSiteConfig(runtime, { path: "hail.yaml" }), /HAIL_DATABASE_URL/u);
  });

  it("stays on top when a running process reads its file again", async () => {
    const read = tree(fewer);
    const parse = (text: string) => layer(JSON.parse(text), read, NOW).config;
    const text = JSON.stringify(file(true, { repos: { "octo-org/gadgets": {} } }));
    const current = followConfig(
      parse(JSON.stringify(file())),
      {
        ...{ origin: FILE, parse, clock: { sleep: () => Promise.resolve() } },
        files: { readText: () => Promise.resolve(text) },
      },
      new MemoryLogger(),
    );
    const config = await current.reread();
    assert.equal(config.repos["octo-org/gadgets"]?.build.attempts, 1);
  });
});

describe("hail config check --stored", () => {
  const shown = (raw: unknown, read: SiteTreeRead) => describeChanges(raw, read, NOW);

  it("shows each change, who made it and what it hides", () => {
    const raw = file(true, {
      defaults: { ...(minimal()["defaults"] as object), build: { attempts: 3 } },
      repos: { "octo-org/widgets": { build: { attempts: 2 } } },
    });
    assert.deepEqual(shown(raw, tree(fewer)), {
      ok: true,
      text: `website changes: 1 in use
  all repositories: build.attempts = 1 (account 1001, 2031-01-02T11:00Z)
    note: the file says something else here
    note: not for octo-org/widgets, the file sets it there
`,
    });
  });

  it("fails, and says what to do, when they are refused", () => {
    const { ok, text } = shown(file(), tree(change("odd\u001b[2J\u202epath", "odd\u009b")));
    assert.equal(ok, false);
    assert.match(text, /NOT USED/u);
    assert.match(text, /reset-website/u);
    for (const hidden of ["\u001b", "\u009b", "\u202e"]) assert.ok(!text.includes(hidden));
    assert.equal(shown(file(), { state: "unreadable" }).ok, false);
    assert.deepEqual(shown(file(), { state: "none" }), {
      ...{ ok: true, text: "website changes: none\n" },
    });
  });
});
