import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PgAgentRunStore } from "../../../src/core/agentRunsPg.js";
import type { Db } from "../../../src/core/db.js";
import type { StateStoreOptions } from "../../../src/core/stateRows.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import type { JobWriteMode } from "../../../src/core/types.js";
import { PgVerdictLog } from "../../../src/core/verdictsPg.js";
import type { CodeHost, ForgeRegistry } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import {
  PgLimitGrantStore,
  PgOptInStore,
  PgStepLedger,
  createStateStores,
  shadowStateOf,
} from "../../../src/pipeline/stores/index.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";

function registry(host: CodeHost): ForgeRegistry {
  return {
    defaultForgeId: "github",
    get: (id) => {
      if (id !== "github") throw new Error("not configured");
      return host;
    },
    ids: () => ["github"],
  };
}

describe("shadowStateOf", () => {
  it("is live only on the write guard's clear answer for the thread's own repository", () => {
    let mode: WriteMode = "live";
    const asked: string[] = [];
    const decide = (repo: { readonly slug: string }): WriteMode => {
      asked.push(repo.slug);
      return mode;
    };
    const host = guardWrites(new FakeCodeHost(), decide, { log: new MemoryLogger() });
    const isShadow = shadowStateOf(registry(host));
    assert.equal(isShadow("octo-org/widgets#7"), false);
    assert.deepEqual(asked, ["octo-org/widgets"]);
    for (const other of ["shadow", "off"] as const) {
      mode = other;
      assert.equal(isShadow("octo-org/widgets#7"), true, other);
    }
  });

  it("treats every doubt as shadow", () => {
    const unguarded = shadowStateOf(registry(new FakeCodeHost()));
    assert.equal(unguarded("octo-org/widgets#7"), true);
    const live = guardWrites(new FakeCodeHost(), () => "live", { log: new MemoryLogger() });
    const isShadow = shadowStateOf(registry(live));
    assert.equal(isShadow("octo-org/widgets#7@elsewhere"), true);
    assert.equal(isShadow("not a thread key"), true);
  });
});

/** A database that keeps the row mode of every insert it is given, and answers nothing useful. */
function recordingDb(): { readonly db: Db; readonly shadowFlags: boolean[] } {
  const shadowFlags: boolean[] = [];
  const query: Db["query"] = (text, params) => {
    const flag = params?.find((value) => typeof value === "boolean");
    if (/^\s*INSERT/u.test(text) && typeof flag === "boolean") shadowFlags.push(flag);
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const db: Db = {
    query,
    transaction: (fn) => fn({ query }),
    retry: (_safety, fn) => fn(1),
    close: () => Promise.resolve(),
  };
  return { db, shadowFlags };
}

const threadKey = "octo-org/widgets#7";
const headSha = "a".repeat(40);

/** Every write that flags its row by the mode, made by a job pinned to `writes`. */
function writesOf(
  db: Db,
  options: StateStoreOptions,
  writes: JobWriteMode,
): Record<string, () => Promise<unknown>> {
  return {
    verdict: () =>
      new PgVerdictLog(db, options).record(
        { threadKey, headSha, source: "internal", verdict: "pass", cycle: 1, detail: {} },
        writes,
      ),
    step: () => new PgStepLedger(db, options).spend({ threadKey, headSha, step: "fix" }, writes),
    optIn: () =>
      new PgOptInStore(db, options).open(threadKey, "2026-03-01T00:00:00Z", undefined, writes),
    grant: () =>
      new PgLimitGrantStore(db, options).grant(
        { threadKey, head: headSha, grantedBy: { id: "101", login: "alice" }, commentId: "1" },
        writes,
      ),
    run: () =>
      new PgAgentRunStore(db, options).start(
        {
          jobId: "job-1",
          threadKey,
          role: "review",
          runner: "helper",
          model: null,
          host: "host-1",
          resultPath: null,
          transcriptPath: null,
        },
        writes,
      ),
  };
}

/** The flag each store wrote. What it makes of the empty answer afterwards does not matter here. */
async function flagsOf(options: StateStoreOptions, writes: JobWriteMode) {
  const { db, shadowFlags } = recordingDb();
  const flags: Record<string, readonly boolean[]> = {};
  for (const [name, write] of Object.entries(writesOf(db, options, writes))) {
    await write().catch(() => undefined);
    flags[name] = shadowFlags.splice(0);
  }
  return flags;
}

const all = (flag: boolean) => ({
  verdict: [flag],
  step: [flag],
  optIn: [flag],
  grant: [flag],
  run: [flag],
});

describe("a row a job writes", () => {
  const fence = unfenced("no database here");
  for (const writes of ["live", "shadow", "off"] as const) {
    for (const nowLive of [true, false]) {
      const live = writes === "live" && nowLive;
      it(`pinned to ${writes}, now ${nowLive ? "live" : "not live"}: ${live ? "live" : "shadow"}`, async () => {
        assert.deepEqual(await flagsOf({ isShadow: () => !nowLive, fence }, writes), all(!live));
      });
    }
  }
});

describe("a live write after a newer process recorded a stricter mode", () => {
  const threadKey = "octo-org/widgets#7";
  const used = new Error("the database was used");
  const fail = (): never => {
    throw used;
  };
  const db: Db = { query: fail, transaction: fail, retry: fail, close: fail };
  const records: Readonly<Record<string, readonly [() => Promise<WriteMode>, object]>> = {
    shadow: [() => Promise.resolve("shadow"), { name: "WriteModeChangedError" }],
    off: [() => Promise.resolve("off"), { name: "WriteModeChangedError" }],
    unreadable: [() => Promise.reject(new Error("down")), { name: "WriteModeChangedError" }],
    live: [() => Promise.resolve("live"), used],
  };

  for (const [name, [recorded, ending]] of Object.entries(records)) {
    it(`recorded ${name}: ${name === "live" ? "is written" : "is refused before the database"}`, async () => {
      const log = new MemoryLogger();
      const host = guardWrites(new FakeCodeHost(), () => "live", { log, recorded });
      const stores = createStateStores(db, registry(host), unfenced("no database here"));
      const key = { threadKey, headSha: "a".repeat(40), step: "fix" };
      for (const writes of [undefined, "live"] as const) {
        await assert.rejects(async () => stores.steps.spend(key, writes), ending);
        await assert.rejects(
          async () => stores.optIns.open(threadKey, "2026-03-01T00:00:00Z", undefined, writes),
          ending,
        );
      }
    });
  }

  it("a withdrawal is made whatever is recorded", async () => {
    const log = new MemoryLogger();
    const recorded = (): Promise<WriteMode> => Promise.resolve("off");
    const host = guardWrites(new FakeCodeHost(), () => "live", { log, recorded });
    const stores = createStateStores(db, registry(host), unfenced("no database here"));
    await assert.rejects(async () => stores.optIns.close(threadKey), used);
    await assert.rejects(async () => stores.commandConsent.markStale(threadKey), used);
  });

  it("does not ask the record for a shadow row", async () => {
    let asked = 0;
    const recorded = (): Promise<WriteMode> => {
      asked += 1;
      return Promise.resolve("live");
    };
    const log = new MemoryLogger();
    const host = guardWrites(new FakeCodeHost(), () => "shadow", { log, recorded });
    const stores = createStateStores(db, registry(host), unfenced("no database here"));
    const key = { threadKey, headSha: "a".repeat(40), step: "fix" };
    await assert.rejects(async () => stores.steps.spend(key, "shadow"), used);
    assert.equal(asked, 0);
  });
});
