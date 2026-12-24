import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_TTL_MS, RESOURCE_KINDS, ownerKey } from "../../src/core/resources.js";
import { toResourceRecord } from "../../src/core/resourcesPg.js";
import { MemoryResourceStore } from "../fakes/resourceStore.js";
import { resourceStoreSuite } from "./resources.suite.js";

resourceStoreSuite("in-memory fake", (clock) =>
  Promise.resolve({ store: new MemoryResourceStore(clock.now), dispose: () => Promise.resolve() }),
);

describe("ledger basics", () => {
  it("spells an owner the same way everywhere", () => {
    assert.equal(ownerKey({ kind: "job", id: "41" }), "job:41");
    assert.equal(ownerKey({ kind: "job", id: "41", lease: "3" }), "job:41@3");
    assert.equal(
      ownerKey({ kind: "thread", id: "octo-org/widgets#7" }),
      "thread:octo-org/widgets#7",
    );
  });

  it("has a finite default expiry for every kind", () => {
    for (const kind of RESOURCE_KINDS) {
      assert.ok(Number.isFinite(DEFAULT_TTL_MS[kind]) && DEFAULT_TTL_MS[kind] > 0, kind);
    }
  });
});

describe("toResourceRecord", () => {
  const at = new Date("2031-03-04T12:00:00Z");
  const raw = {
    id: "12",
    kind: "workspace",
    locator: path.resolve("/srv/hail/work/ws"),
    generation: null,
    marker: null,
    host: "worker-a",
    owner_kind: "job",
    owner_id: "41",
    owner_lease: null,
    holder_kind: null,
    holder_id: null,
    holder_lease: null,
    depends_on: null,
    state: "active",
    version: 3,
    size_bytes: "5000000000",
    created_at: at,
    expires_at: at,
    last_used_at: at,
    updated_at: at,
    released_at: null,
    attempts: 0,
    error: null,
    meta: { purpose: "review" },
  };

  it("maps a database row, including a size beyond 32 bits", () => {
    const record = toResourceRecord(raw);
    assert.equal(record.sizeBytes, 5_000_000_000);
    assert.deepEqual(record.owner, { kind: "job", id: "41" });
    assert.equal(record.holder, null);
    assert.equal(record.version, 3);
  });

  it("rejects a row it does not understand instead of guessing", () => {
    assert.throws(() => toResourceRecord({ ...raw, kind: "spaceship" }), TypeError);
    assert.throws(() => toResourceRecord({ ...raw, state: "zombie" }), TypeError);
    assert.throws(() => toResourceRecord({ ...raw, created_at: "yesterday" }), TypeError);
    assert.throws(() => toResourceRecord({ ...raw, owner_id: null }), TypeError);
    assert.throws(() => toResourceRecord(null), TypeError);
  });
});
