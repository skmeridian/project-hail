import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import {
  compareSharedSettings,
  differingSettings,
  sharedSettingsOf,
} from "../../../src/cli/compose/sharedSettings.js";
import { parseConfig } from "../../../src/config/parse.js";
import { PgWorkerPresenceStore } from "../../../src/core/workerPresence.js";
import type { WorkerSelf } from "../../../src/core/workerPresence.js";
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

  /** A worker that starts with this file: it signs in and says who differs. */
  async function start(instanceId: string, workerId: string, patch: Raw = {}) {
    const log = new MemoryLogger();
    const presence = new PgWorkerPresenceStore(scratch.db);
    const own = sharedSettingsOf(fileWith(patch));
    const self: WorkerSelf = {
      ...{ instanceId, workerId, host: `host-${workerId}`, mode: "loop", version: "1.2.3" },
      ...{ capabilities: new Set(), settings: { general: own.general, repos: own.repos } },
    };
    await presence.announce(self);
    await compareSharedSettings({ presence, log }, own, self);
    const said = log.events
      .map(({ name, fields }) => [name, fields?.["other_worker"], fields?.["settings"]])
      .sort((one, two) => JSON.stringify(one).localeCompare(JSON.stringify(two)));
    return { said, stop: () => presence.leave(self) };
  }
  const differs = (worker: string, ...settings: string[]) => [
    ...["worker.settings.differ.warn", worker, settings],
  ];
  const off = { repos: { "octo-org/widgets": { mode: "off" } } };

  it("names every running worker that differs, again after a restart", async () => {
    assert.deepEqual((await start("one", "a")).said, [], "nobody else runs");
    const b = await start("one", "b", { ...off, budgets });
    assert.deepEqual(b.said, [differs("a", "budgets", "mode")]);
    const c = await start("one", "c", off);
    assert.deepEqual(c.said, [differs("a", "mode"), differs("b", "budgets")]);

    await b.stop();
    const again = await start("one", "b2", { ...off, budgets });
    assert.deepEqual(
      again.said,
      [differs("a", "budgets", "mode"), differs("c", "budgets")],
      "its own earlier row hides nothing, and is not another worker",
    );
    assert.deepEqual((await start("two", "x")).said, [], "another instance has its own settings");
  });

  it("compares with nobody that is gone or did not say", async () => {
    await (await start("three", "a", off)).stop();
    await start("three", "killed", off);
    await start("three", "older", off);
    await scratch.db.query(
      "UPDATE worker_presence SET last_seen_at = now() - interval '6 minutes' WHERE worker_id = 'killed'",
    );
    await scratch.db.query("UPDATE worker_presence SET settings = NULL WHERE worker_id = 'older'");
    assert.deepEqual((await start("three", "b")).said, []);
  });

  it("stores no value, and a failure does not stop the worker", async () => {
    await start("four", "f", { budgets });
    const { rows } = await scratch.db.query(
      "SELECT settings::text AS text FROM worker_presence WHERE worker_id = 'f'",
    );
    assert.match(String(rows[0]?.["text"]), /"budgets"/u);
    assert.doesNotMatch(String(rows[0]?.["text"]), /7411|agent_runs/u);
    const log = new MemoryLogger();
    const presence = { list: () => Promise.reject(new Error("gone")) };
    const worker = { instanceId: "four", workerId: "g" };
    await compareSharedSettings({ presence, log }, sharedSettingsOf(fileWith()), worker);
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
