import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { doubtingFence, repoIdentities } from "../../../src/cli/compose/repoIdentity.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import type { WriteFence } from "../../../src/core/ownershipFence.js";
import { ThreadRenamedError } from "../../../src/core/threadNames.js";
import type { ForgeRegistry, RepoRef } from "../../../src/forge/types.js";
import { HostError } from "../../../src/forge/types.js";
import { MemoryLogger } from "../../fakes/logger.js";

const widgets: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };
const gadgets: RepoRef = { forgeId: "main", slug: "octo-org/gadgets" };

const clock = (): Date => new Date(0);
const MINUTE = 60_000;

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
      clock,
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
      clock,
    );
    await table.start();
    assert.equal(table.leaseKeyOf({ ...widgets, id: "12" }), null);
    assert.notEqual(table.leaseKeyOf({ ...widgets, id: "11" }), null);
  });

  it("refuses to start on an adapter that cannot read ids, and never uses the slug", async () => {
    const table = repoIdentities(forges(), [widgets], new MemoryLogger(), clock);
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
    const table = repoIdentities(forges(ids), [widgets, gadgets], log, clock);
    await table.start();
    assert.equal(table.leaseKeyOf(gadgets), null);
    assert.ok(!JSON.stringify(log).includes("invented text"), "the forge's text is not logged");
    ids.set(gadgets.slug, "12");
    await table.resolve();
    assert.equal(table.leaseKeys().length, 2);
  });

  it("refuses to start when nothing could be identified", async () => {
    const table = repoIdentities(forges(new Map()), [widgets], new MemoryLogger(), clock);
    await assert.rejects(table.start(), /no served repository could be identified/u);
  });
});

describe("repoIdentities, when a name is given to another repository while the worker runs", () => {
  const key = (id: string): string => `https://forge.example#id:${id}`;

  /** A started table for one repository, with the ids its forge answers and a clock to move. */
  async function started() {
    const ids = new Map([[widgets.slug, "11"]]);
    const log = new MemoryLogger();
    let time = 0;
    const table = repoIdentities(forges(ids), [widgets], log, () => new Date(time));
    await table.start();
    const later = async (ms: number): Promise<string[]> => {
      time += ms;
      await table.resolve();
      return table.leaseKeys();
    };
    return { ids, log, table, later };
  }

  it("reads an id again after a bounded time, and not before", async () => {
    const { ids, log, later } = await started();
    ids.set(widgets.slug, "22");
    assert.deepEqual(await later(9 * MINUTE), [key("11")]);
    assert.ok(!log.names().includes("ownership.identity-changed"));
    assert.deepEqual(await later(MINUTE), [key("22")]);
    assert.ok(log.names().includes("ownership.identity-changed"));
  });

  it("reads it again at once when a reference carries another id", async () => {
    const { ids, table, later } = await started();
    ids.set(widgets.slug, "22");
    assert.equal(table.leaseKeyOf({ ...widgets, id: "22" }), null);
    assert.deepEqual(await later(0), [key("22")]);
    assert.equal(table.leaseKeyOf({ ...widgets, id: "22" }), key("22"));
  });

  it("reads it again at once when the fence refuses a write because of the id, and only then", async () => {
    const { ids, table, later } = await started();
    ids.set(widgets.slug, "22");
    const tx = { query: () => Promise.resolve({ rows: [] }) };
    const refusing = (error: Error): WriteFence =>
      doubtingFence(
        () => Promise.reject(error),
        () => table,
        "main",
      );
    const other = new Error("connection lost");
    await assert.rejects(refusing(other)(tx, "octo-org/widgets#1"), other);
    assert.deepEqual(await later(0), [key("11")]);

    await assert.rejects(
      refusing(new ThreadRenamedError())(tx, "octo-org/widgets#1"),
      ThreadRenamedError,
      "the write stays refused",
    );
    assert.deepEqual(await later(0), [key("22")]);
  });

  it("does nothing for the repository while a doubted id cannot be read again", async () => {
    const { ids, table, later } = await started();
    ids.clear();
    table.doubt(widgets);
    assert.deepEqual(await later(0), []);
    assert.equal(table.leaseKeyOf(widgets), null);
    assert.deepEqual(await later(0), []);
    ids.set(widgets.slug, "22");
    assert.deepEqual(await later(0), [key("22")]);
  });

  it("keeps an id nothing contradicts through a short outage, but not through a long one", async () => {
    const { ids, later } = await started();
    ids.clear();
    assert.deepEqual(await later(10 * MINUTE), [key("11")]);
    assert.deepEqual(await later(0), [key("11")]);
    ids.set(widgets.slug, "11");
    assert.deepEqual(await later(0), [key("11")], "read again before the next due time");
    ids.clear();
    assert.deepEqual(await later(10 * MINUTE), [key("11")], "the count started again");
    assert.deepEqual(await later(0), [key("11")]);
    assert.deepEqual(await later(0), []);
  });
});
