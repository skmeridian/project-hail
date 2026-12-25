import assert from "node:assert/strict";
import { it } from "node:test";

import { ownerOfEntry } from "../../../src/pipeline/handlers/queueEntry.js";

const HAIL = { login: "hail-bot[bot]", id: "41" };
const BOB = { login: "bob", id: "7" };
const AT = "2026-01-01T12:00:00.000Z";
const SOON = "2026-01-01T12:00:03Z";
const LATER = "2026-01-01T12:10:00Z";

it("an entry is Hail's only when the account and the entry itself agree", () => {
  const byId = { entryId: "e1", enqueuedAt: AT };
  const byTime = { enqueuedAt: AT };
  for (const [entry, detail, owner] of [
    [{ id: "e1", enqueuedAt: LATER, enqueuedBy: HAIL }, byId, "hail"],
    [{ id: "e2", enqueuedAt: SOON, enqueuedBy: HAIL }, byId, "other"],
    [{ id: "e1", enqueuedAt: SOON, enqueuedBy: BOB }, byId, "other"],
    [{ id: "e2" }, byId, "other"],
    [{ id: "e1", enqueuedAt: SOON }, byId, "unsure"],
    [{ enqueuedAt: SOON, enqueuedBy: HAIL }, byId, "hail"],
    [{ id: "e1", enqueuedAt: SOON, enqueuedBy: HAIL }, byTime, "hail"],
    [{ id: "e1", enqueuedAt: LATER, enqueuedBy: HAIL }, byTime, "unsure"],
    [{ id: "e1", enqueuedBy: HAIL }, byTime, "unsure"],
    [{ enqueuedAt: SOON, enqueuedBy: { login: HAIL.login } }, byTime, "unsure"],
    [{ id: "e1", enqueuedAt: SOON, enqueuedBy: HAIL }, null, "unsure"],
  ] as const) {
    assert.equal(ownerOfEntry(["41"], entry, detail), owner, JSON.stringify({ entry, detail }));
  }
});
