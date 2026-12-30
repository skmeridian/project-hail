import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { receive, viewFor } from "../../src/web/receive.js";
import { signBody } from "../../src/web/signature.js";
import type { Envelope } from "../../src/web/wire.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const KEY = "invented-long-signing-key-for-tests-001";
const snapshot: StatusSnapshot = {
  schema: 1,
  readAt: NOW,
  everySeconds: 60,
  worker: { state: "unknown", lastSign: null },
  pullRequests: { total: 0, shown: 0, counts: {}, entries: [] },
  issues: { total: 0, shown: 0, counts: {}, entries: [] },
  health: null,
};
const envelope: Envelope = {
  schema: 1,
  readAt: NOW,
  everySeconds: 60,
  views: [{ readers: ["123"], snapshot }],
  changes: null,
};
const raw = new TextEncoder().encode(JSON.stringify(envelope));
const headers = signBody(KEY, NOW, raw);
const call = (patch: Partial<Parameters<typeof receive>[0]> = {}) =>
  receive({ raw, headers, secrets: [KEY], now: NOW, stored: null, ...patch });

describe("status snapshot receive", () => {
  it("stores a signed, valid new snapshot with its arrival time", () => {
    assert.deepEqual(call(), { kind: "store", envelope, arrivedAt: NOW });
  });

  it("returns each refusal class in order", () => {
    assert.deepEqual(call({ raw: new Uint8Array(256 * 1024 + 1) }), {
      kind: "refused",
      status: 413,
    });
    assert.deepEqual(call({ headers: { ...headers, signature: "0".repeat(64) } }), {
      kind: "refused",
      status: 401,
    });
    const invalid = new TextEncoder().encode("not json");
    assert.deepEqual(call({ raw: invalid }), { kind: "refused", status: 401 });
    assert.deepEqual(call({ raw: invalid, headers: signBody(KEY, NOW, invalid) }), {
      kind: "refused",
      status: 422,
    });
    assert.deepEqual(call({ stored: { readAt: NOW } }), { kind: "refused", status: 409 });
    const futureEnvelope = { ...envelope, readAt: new Date(NOW.getTime() + 301_000) };
    const futureRaw = new TextEncoder().encode(JSON.stringify(futureEnvelope));
    assert.deepEqual(call({ raw: futureRaw, headers: signBody(KEY, NOW, futureRaw) }), {
      kind: "refused",
      status: 422,
    });
  });

  it("refuses facts that were read long ago, although they are signed now", () => {
    const old = new Date(NOW.getTime() - 301_000);
    for (const late of [
      { ...envelope, readAt: old },
      { ...envelope, views: [{ readers: ["123"], snapshot: { ...snapshot, readAt: old } }] },
    ]) {
      const body = new TextEncoder().encode(JSON.stringify(late));
      assert.deepEqual(call({ raw: body, headers: signBody(KEY, NOW, body) }), {
        kind: "refused",
        status: 422,
      });
    }
  });

  it("returns only a view that names the account", () => {
    assert.equal(viewFor(envelope, "123"), snapshot);
    assert.equal(viewFor(envelope, "456"), null);
  });
});
