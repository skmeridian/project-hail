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

/** What is agreed to, in memory: the first id of a name, until a test changes it. */
function agreements() {
  const agreed = new Map<string, string>();
  const agree = (name: string, leaseKey: string): Promise<boolean> => {
    if (!agreed.has(name)) agreed.set(name, leaseKey);
    return Promise.resolve(agreed.get(name) === leaseKey);
  };
  return { agreed, agree };
}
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
      agreements().agree,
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
      agreements().agree,
    );
    await table.start();
    assert.equal(table.leaseKeyOf({ ...widgets, id: "12" }), null);
    assert.notEqual(table.leaseKeyOf({ ...widgets, id: "11" }), null);
  });

  it("refuses to start on an adapter that cannot read ids, and never uses the slug", async () => {
    const table = repoIdentities(
      forges(),
      [widgets],
      new MemoryLogger(),
      clock,
      agreements().agree,
    );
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
    const table = repoIdentities(forges(ids), [widgets, gadgets], log, clock, agreements().agree);
    await table.start();
    assert.equal(table.leaseKeyOf(gadgets), null);
    assert.ok(!JSON.stringify(log).includes("invented text"), "the forge's text is not logged");
    ids.set(gadgets.slug, "12");
    await table.resolve();
    assert.equal(table.leaseKeys().length, 2);
  });

  it("refuses to start when nothing could be identified", async () => {
    const table = repoIdentities(
      forges(new Map()),
      [widgets],
      new MemoryLogger(),
      clock,
      agreements().agree,
    );
    await assert.rejects(table.start(), /no served repository could be identified/u);
  });
});

describe("repoIdentities, when a name is given to another repository while the worker runs", () => {
  const key = (id: string): string => `https://forge.example#id:${id}`;

  /** A started table for one repository, with the ids its forge answers and a clock to move. */
  async function started() {
    const ids = new Map([[widgets.slug, "11"]]);
    const log = new MemoryLogger();
    const { agreed, agree } = agreements();
    let time = 0;
    const table = repoIdentities(forges(ids), [widgets], log, () => new Date(time), agree);
    await table.start();
    const later = async (ms: number): Promise<string[]> => {
      time += ms;
      await table.resolve();
      return table.leaseKeys();
    };
    const confirm = (id: string): void => void agreed.set("main:octo-org/widgets", key(id));
    const events = (name: string): number => log.names().filter((each) => each === name).length;
    return { ids, log, table, later, confirm, events };
  }

  it("holds the name at the next read, says so once, and goes on when it is confirmed", async () => {
    const { ids, table, later, confirm, events } = await started();
    ids.set(widgets.slug, "22");
    assert.deepEqual(await later(9 * MINUTE), [key("11")], "not read again yet");
    assert.equal(table.held(), 0);
    assert.deepEqual(await later(MINUTE), []);
    assert.equal(table.leaseKeyOf(widgets), null);
    assert.equal(table.leaseKeyOf({ ...widgets, id: "22" }), null);
    assert.deepEqual(await later(0), []);
    assert.equal(table.held(), 1);
    assert.equal(events("ownership.identity-held"), 1);

    confirm("22");
    assert.deepEqual(await later(0), [key("22")], "a held name is read at every pass");
    assert.equal(table.held(), 0);
    assert.equal(events("ownership.identity-agreed"), 1);
    assert.equal(table.leaseKeyOf({ ...widgets, id: "22" }), key("22"));
  });

  it("goes on by itself when the name is back with the agreed repository", async () => {
    const { ids, table, later } = await started();
    ids.set(widgets.slug, "22");
    assert.deepEqual(await later(10 * MINUTE), []);
    ids.set(widgets.slug, "11");
    assert.deepEqual(await later(0), [key("11")]);
    assert.equal(table.held(), 0);
  });

  it("holds it from the start, and still runs so that a confirmation is seen", async () => {
    const { agreed, agree } = agreements();
    agreed.set("main:octo-org/widgets", key("11"));
    const ids = new Map([[widgets.slug, "22"]]);
    const table = repoIdentities(forges(ids), [widgets], new MemoryLogger(), clock, agree);
    await table.start();
    assert.deepEqual(table.leaseKeys(), []);
    assert.equal(table.held(), 1);
  });

  it("uses no id while the agreement cannot be read", async () => {
    const ids = new Map([[widgets.slug, "11"]]);
    const log = new MemoryLogger();
    const unreadable = () => Promise.reject(new Error("connection lost"));
    const table = repoIdentities(forges(ids), [widgets], log, clock, unreadable);
    await assert.rejects(table.start(), /no served repository could be identified/u);
    assert.equal(table.leaseKeyOf(widgets), null);
  });

  it("drops the former id at once when the name has another one and the agreement cannot be read", async () => {
    const ids = new Map([[widgets.slug, "11"]]);
    let time = 0;
    let readable = true;
    const table = repoIdentities(
      forges(ids),
      [widgets],
      new MemoryLogger(),
      () => new Date(time),
      () => (readable ? Promise.resolve(true) : Promise.reject(new Error("connection lost"))),
    );
    await table.start();
    readable = false;
    time += 10 * MINUTE;
    await table.resolve();
    assert.deepEqual(table.leaseKeys(), [key("11")], "the same id survives a short outage");
    ids.set(widgets.slug, "22");
    await table.resolve();
    assert.deepEqual(table.leaseKeys(), []);
  });

  it("reads it again at once when a reference carries another id", async () => {
    const { ids, table, later } = await started();
    ids.set(widgets.slug, "22");
    assert.equal(table.leaseKeyOf({ ...widgets, id: "22" }), null);
    assert.deepEqual(await later(0), []);
    assert.equal(table.held(), 1);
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
    assert.deepEqual(await later(0), []);
  });

  it("does nothing for the repository while a doubted id cannot be read again", async () => {
    const { ids, table, later } = await started();
    ids.clear();
    table.doubt(widgets);
    assert.deepEqual(await later(0), []);
    assert.equal(table.leaseKeyOf(widgets), null);
    assert.deepEqual(await later(0), []);
    ids.set(widgets.slug, "11");
    assert.deepEqual(await later(0), [key("11")]);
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
