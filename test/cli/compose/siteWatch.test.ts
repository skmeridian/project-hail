import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { layer } from "../../../src/cli/compose/siteConfig.js";
import type { Layered } from "../../../src/cli/compose/siteConfig.js";
import { siteWatch } from "../../../src/cli/compose/siteWatch.js";
import type { SiteTreeRead, StoredSiteChange } from "../../../src/core/siteTree.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const file = minimal({ website: { changes: { enabled: true } } });
const change = (value: number, until: string | null = null): StoredSiteChange => ({
  ...{ repo: null, path: "build.attempts", value, by: "1001" },
  ...{ at: "2020-01-01T00:00:00.000Z", until },
});
const tree = (revision: number, ...changes: StoredSiteChange[]): SiteTreeRead => ({
  state: "tree",
  tree: { revision, changes },
});

function watched(first: SiteTreeRead, raw: unknown = file) {
  const clock = new FakeClock();
  const log = new MemoryLogger();
  const now = { stored: first, broken: false };
  const load = (): Promise<Layered> => Promise.resolve(layer(raw, now.stored, clock.now()));
  const read = (): Promise<SiteTreeRead> =>
    now.broken ? Promise.reject(new Error("down")) : Promise.resolve(now.stored);
  const site = { ...layer(raw, first, clock.now()), again: load };
  const look = siteWatch({ site, read, clock, log });
  const after = (ms: number) => {
    clock.advance(ms);
    return look?.();
  };
  return { clock, log, now, look, after };
}

describe("a running process and the settings changed on the website", () => {
  it("does not look where the file allows no changes", () => {
    assert.equal(watched({ state: "none" }, minimal()).look, undefined);
  });

  it("ends a minute after the last change, and says so once", async () => {
    const w = watched({ state: "none" });
    assert.equal(await w.after(0), false);
    w.now.stored = tree(1, change(1));
    assert.equal(await w.after(15_000), false);
    w.now.stored = tree(2, change(1));
    assert.equal(await w.after(45_000), false);
    assert.equal(await w.after(59_000), false);
    assert.equal(await w.after(1_000), true);
    w.now.stored = tree(3);
    assert.equal(await w.after(15_000), true, "it stays decided");
    assert.deepEqual(w.log.names(), ["config.site-changed"]);
  });

  it("ends after five minutes when changes keep coming", async () => {
    const w = watched({ state: "none" });
    const answers: (boolean | undefined)[] = [];
    for (let revision = 1; revision <= 21; revision += 1) {
      w.now.stored = tree(revision, change(1));
      answers.push(await w.after(15_000));
    }
    assert.equal(answers.indexOf(true), 20);
  });

  it("ends when a change ends by itself, and the next process goes on", async () => {
    const until = new Date(new FakeClock().now().getTime() + 30_000).toISOString();
    const w = watched(tree(4, change(1, until)));
    assert.equal(await w.after(29_000), false);
    assert.equal(await w.after(1_000), true);
    // The ended change still lies in the database.
    const next = layer(file, w.now.stored, w.clock.now());
    const second = siteWatch({
      site: { ...next, again: () => assert.fail("nothing is refused") },
      read: () => Promise.resolve(w.now.stored),
      ...{ clock: w.clock, log: w.log },
    });
    w.clock.advance(600_000);
    assert.equal(await second?.(), false);
  });

  it("comes back from refused changes as soon as all fits, not before", async () => {
    const w = watched(tree(4, change(99)));
    assert.equal(await w.after(600_000), false);
    w.now.stored = tree(5, change(98));
    assert.equal(await w.after(600_000), false);
    w.now.stored = tree(6);
    assert.equal(await w.after(15_000), true);
  });

  it("goes on while it cannot look, and says so once each time", async () => {
    const w = watched({ state: "none" });
    w.now.broken = true;
    assert.equal(await w.after(0), false);
    assert.equal(await w.after(600_000), false);
    w.now.broken = false;
    assert.equal(await w.after(15_000), false);
    w.now.stored = { state: "unreadable" };
    assert.equal(await w.after(15_000), false);
    assert.deepEqual(w.log.names(), ["config.site-look.error", "config.site-look.error"]);
  });
});
