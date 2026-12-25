import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  recordWriteModes,
  recordedMode,
  writeModeKey,
} from "../../../src/cli/compose/recordedModes.js";
import { writeModeFor } from "../../../src/cli/compose/forges.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import type { RepoRef } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryRuntimeConfigStore } from "../../fakes/memoryRuntimeConfigStore.js";

const INSTANCE = "hail-test";
const REPO: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };

function config(repos: Readonly<Record<string, WriteMode>>): HailConfig {
  const listed = Object.entries(repos).map(([slug, mode]) => [slug, { mode }] as const);
  return parseConfig(
    minimal({ routing: { instance_id: INSTANCE }, repos: Object.fromEntries(listed) }),
  );
}

/** A process of the instance: its hosts are guarded by the configuration it loaded and by the record. */
function processWith(store: MemoryRuntimeConfigStore, cfg: HailConfig) {
  const fake = new FakeCodeHost();
  const pr = fake.addPr();
  fake.clearCalls();
  const host = guardWrites(fake, writeModeFor(cfg), {
    log: new MemoryLogger(),
    recorded: (repo) => recordedMode(store, INSTANCE, repo),
  });
  return {
    fake,
    start: () => recordWriteModes(store, cfg, INSTANCE),
    post: () => host.comments.post({ kind: "pr", repo: REPO, number: pr.ref.number }, "hello"),
  };
}

describe("recorded write modes", () => {
  for (const stricter of ["shadow", "off"] as const) {
    it(`an old live process sends nothing once a new one started with ${stricter}`, async () => {
      const store = new MemoryRuntimeConfigStore(new FakeClock());
      const old = processWith(store, config({ "octo-org/widgets": "live" }));
      await old.start();
      await old.post();
      assert.equal(old.fake.writes().length, 1);
      await processWith(store, config({ "octo-org/widgets": stricter })).start();
      await assert.rejects(old.post(), { name: "WriteModeChangedError", retryClass: "transient" });
      assert.equal(old.fake.writes().length, 1);
    });
  }

  it("an old live process sends nothing to a repository that is no longer listed", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    const old = processWith(store, config({ "octo-org/widgets": "live" }));
    await old.start();
    await processWith(store, config({ "octo-org/gears": "live" })).start();
    await assert.rejects(old.post(), { name: "WriteModeChangedError" });
    assert.deepEqual(old.fake.writes(), []);
  });

  it("an old shadow process stays in shadow when a new one starts live", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    const old = processWith(store, config({ "octo-org/widgets": "shadow" }));
    await old.start();
    await processWith(store, config({ "octo-org/widgets": "live" })).start();
    await old.post();
    assert.deepEqual(old.fake.writes(), []);
  });

  it("writes only what changed, so the audit trail shows switches and not starts", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    const cfg = config({ "octo-org/widgets": "live" });
    await recordWriteModes(store, cfg, INSTANCE);
    await recordWriteModes(store, cfg, INSTANCE);
    await recordWriteModes(store, config({ "octo-org/widgets": "shadow" }), INSTANCE);
    const values = (await store.audit()).map((row) => row.newValue).sort();
    assert.deepEqual(values, ["live", "shadow"]);
  });

  it("leaves the records of other instances and other settings alone", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    // An id that begins with this instance's id and the separator.
    const neighbour = writeModeKey(`${INSTANCE}:b`, REPO);
    await store.set(neighbour, "live", "test");
    await store.set("kill-switch", true, "test");
    await recordWriteModes(store, config({ "octo-org/gears": "shadow" }), INSTANCE);
    assert.equal(await store.get(neighbour), "live");
    assert.equal(await store.get("kill-switch"), true);
  });

  it("a missing or unknown record is an error, and letter case does not matter", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    await assert.rejects(recordedMode(store, INSTANCE, REPO));
    await store.set(writeModeKey(INSTANCE, REPO), "LIVE", "test");
    await assert.rejects(recordedMode(store, INSTANCE, REPO));
    await store.set(writeModeKey(INSTANCE, REPO), "live", "test");
    const upper = { ...REPO, slug: "Octo-Org/Widgets" };
    assert.equal(await recordedMode(store, INSTANCE, upper), "live");
  });
});
