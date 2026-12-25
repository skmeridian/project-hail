import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CodeHost, ForgeRegistry } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { shadowStateOf } from "../../../src/pipeline/stores/index.js";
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
