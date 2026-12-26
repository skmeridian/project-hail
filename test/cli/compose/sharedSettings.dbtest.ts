import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import {
  compareSharedSettings,
  differingSettings,
  sharedSettingsOf,
} from "../../../src/cli/compose/sharedSettings.js";
import { parseConfig } from "../../../src/config/parse.js";
import { createRepoOwnershipStore } from "../../../src/core/ownershipPg.js";
import { PgRuntimeConfigStore } from "../../../src/core/runtimeConfig.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";

const fileWith = (patch: Raw = {}) => parseConfig(minimal(patch));
const budgets = { limits: [{ scope: "repo", unit: "agent_runs", window: "per_day", limit: 7411 }] };

describe("the settings that the workers of one instance share", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  /** What a worker that starts with this file logs. */
  async function start(instanceId: string, workerId: string, patch: Raw = {}) {
    const { db } = scratch;
    const log = new MemoryLogger();
    const deps = { db, store: new PgRuntimeConfigStore(db), log };
    await compareSharedSettings(deps, fileWith(patch), { instanceId, workerId });
    return log.events.map(({ name, fields }) => [name, fields?.["settings"]]);
  }

  it("names what differs from the worker that started last, while another one runs", async () => {
    const { db } = scratch;
    const off = { repos: { "octo-org/widgets": { mode: "off" } } };
    assert.deepEqual(await start("one", "a"), [], "the first one has nothing to compare with");
    assert.deepEqual(await start("one", "b", off), [], "nobody else runs: an ordinary change");
    await createRepoOwnershipStore(db, "b").claim("https://forge.example#id:1", "one", 60_000);
    assert.deepEqual(await start("one", "b"), [], "its own share is not another worker");
    assert.deepEqual(await start("one", "c", off), [["worker.settings.differ.warn", ["mode"]]]);
    assert.deepEqual(await start("one", "d", off), [], "the same as the one before");
    assert.deepEqual(await start("two", "e"), [], "another instance has settings of its own");
  });

  it("stores no value, and a failure does not stop the worker", async () => {
    await start("three", "a", { budgets });
    const { rows } = await scratch.db.query(
      "SELECT value::text AS text FROM runtime_config WHERE key = 'worker.shared_settings:three'",
    );
    assert.equal(rows.length, 1);
    assert.doesNotMatch(String(rows[0]?.["text"]), /7411|agent_runs/u);
    const log = new MemoryLogger();
    const store = { get: () => Promise.reject(new Error("gone")), set: () => Promise.resolve() };
    const worker = { instanceId: "three", workerId: "b" };
    await compareSharedSettings({ db: scratch.db, store, log }, fileWith(), worker);
    assert.deepEqual(log.names(), ["worker.settings.error"]);
  });

  it("compares the settings and not how the file is written", () => {
    const own = sharedSettingsOf(fileWith());
    const names = (patch: Raw): string[] => {
      const { general, repos } = sharedSettingsOf(fileWith(patch));
      return differingSettings({ general: { ...general }, repos: { ...repos } }, own);
    };
    assert.deepEqual(names({ workspace: { root: "/elsewhere" } }), [], "a path is the host's own");
    assert.deepEqual(names({ budgets }), ["budgets"]);
    const more = { "octo-org/widgets": {}, "octo-org/tools": {} };
    assert.deepEqual(names({ repos: more }), ["repos"]);
    const [there, back] = [more, Object.fromEntries(Object.entries(more).reverse())].map((repos) =>
      sharedSettingsOf(fileWith({ repos })),
    );
    assert.ok(there !== undefined && back !== undefined);
    assert.deepEqual(
      differingSettings({ general: { ...there.general }, repos: { ...there.repos } }, back),
      [],
    );
    assert.deepEqual(differingSettings({ general: {}, repos: own.repos }, own), [], "an older one");
  });
});
