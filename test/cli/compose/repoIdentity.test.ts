import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { repoIdentities } from "../../../src/cli/compose/repoIdentity.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import type { ForgeRegistry, RepoRef } from "../../../src/forge/types.js";
import { HostError } from "../../../src/forge/types.js";
import { MemoryLogger } from "../../fakes/logger.js";

const widgets: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };
const gadgets: RepoRef = { forgeId: "main", slug: "octo-org/gadgets" };

/** A registry whose one forge answers ids from `ids`; without `ids` its adapter cannot read any. */
function forges(ids?: Map<string, string>): ForgeRegistry {
  const stableId = (repo: RepoRef): Promise<string> => {
    const id = ids?.get(repo.slug);
    return id === undefined
      ? Promise.reject(new HostError("not_found", "invented text", 404))
      : Promise.resolve(id);
  };
  const host = {
    instance: "https://forge.example",
    repo: ids === undefined ? {} : { stableId },
  };
  return {
    defaultForgeId: "main",
    ids: () => ["main"],
    get: () => host,
  } as unknown as ForgeRegistry;
}

describe("repoIdentities", () => {
  it("keys a lease by the forge's id, whatever the slug's letter case", async () => {
    const table = repoIdentities(
      forges(new Map([[widgets.slug, "11"]])),
      [widgets],
      new MemoryLogger(),
    );
    assert.equal(table.leaseKeyOf(widgets), null, "nothing is known before the read");
    await table.start();
    const key = "https://forge.example#id:11";
    assert.equal(table.leaseKeyOf({ ...widgets, slug: "Octo-Org/Widgets" }), key);
    assert.deepEqual(table.leaseKeys(), [key]);
  });

  it("has no key for a reference that names another repository under the same slug", async () => {
    const table = repoIdentities(
      forges(new Map([[widgets.slug, "11"]])),
      [widgets],
      new MemoryLogger(),
    );
    await table.start();
    assert.equal(table.leaseKeyOf({ ...widgets, id: "12" }), null);
    assert.notEqual(table.leaseKeyOf({ ...widgets, id: "11" }), null);
  });

  it("refuses to start on an adapter that cannot read ids, and never uses the slug", async () => {
    const table = repoIdentities(forges(), [widgets], new MemoryLogger());
    await assert.rejects(table.start(), (error: unknown) => {
      assert.ok(error instanceof ComposeError);
      assert.match(error.message, /forges\.main: the adapter cannot read .* immutable id/u);
      return true;
    });
    assert.equal(table.leaseKeyOf(widgets), null);
  });

  it("goes on without an unreadable repository and picks it up later", async () => {
    const ids = new Map([[widgets.slug, "11"]]);
    const log = new MemoryLogger();
    const table = repoIdentities(forges(ids), [widgets, gadgets], log);
    await table.start();
    assert.equal(table.leaseKeyOf(gadgets), null);
    assert.ok(!JSON.stringify(log).includes("invented text"), "the forge's text is not logged");
    ids.set(gadgets.slug, "12");
    await table.resolve();
    assert.equal(table.leaseKeys().length, 2);
  });

  it("refuses to start when nothing could be identified", async () => {
    const table = repoIdentities(forges(new Map()), [widgets], new MemoryLogger());
    await assert.rejects(table.start(), /no served repository could be identified/u);
  });
});
