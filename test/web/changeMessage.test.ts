import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";

import { readMessage, signMessage, verifyMessage } from "../../src/web/changeMessage.js";

const rawKey = (der: Buffer): string => der.subarray(-32).toString("base64url");
const pair = () => {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKey:
      "ed25519-private:" + rawKey(keys.privateKey.export({ format: "der", type: "pkcs8" })),
    publicKey: "ed25519-public:" + rawKey(keys.publicKey.export({ format: "der", type: "spki" })),
  };
};
const makeRaw = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schema: 1,
    site: "https://site.example",
    id: "123e4567-e89b-42d3-a456-426614174000",
    account: "1001",
    at: "2026-12-29T12:00:00.000Z",
    revision: 4,
    set: [{ repo: "octo-org/widgets", path: "build.enabled", value: false, until: null }],
    ...patch,
  });
const now = new Date("2026-12-29T12:00:00.000Z");

test("Ed25519 signs the fixed prefix and exact text, and accepts the second rotation key", () => {
  const first = pair();
  const second = pair();
  const raw = makeRaw();
  const signature = signMessage(second.privateKey, raw);
  assert.equal(verifyMessage(second.publicKey, raw, signature), true);
  assert.deepEqual(
    readMessage([first.publicKey, second.publicKey], raw, signature, {
      sites: ["https://site.example"],
      now,
    }),
    { ok: true, message: JSON.parse(raw) as unknown },
  );
  assert.equal(verifyMessage(second.publicKey, `${raw} `, signature), false);
  assert.equal(
    readMessage([first.publicKey], raw, signature, { sites: ["https://site.example"], now }).ok,
    false,
  );
  const noPrefix = sign(null, Buffer.from(raw), createPrivate(second.privateKey)).toString(
    "base64url",
  );
  assert.equal(verifyMessage(second.publicKey, raw, noPrefix), false);
});

function createPrivate(value: string) {
  return createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(value.split(":")[1] ?? "", "base64url"),
    ]),
    format: "der",
    type: "pkcs8",
  });
}

test("rejects signature, shape, site and both time bounds with closed reasons", () => {
  const key = pair();
  const check = (raw: string, at = now, site = "https://site.example") => {
    const signature = signMessage(key.privateKey, raw);
    return readMessage([key.publicKey], raw, signature, { sites: [site], now: at });
  };
  assert.deepEqual(
    readMessage([key.publicKey], makeRaw(), "bad", { sites: ["https://site.example"], now }),
    { ok: false, reason: "signature" },
  );
  assert.deepEqual(check("{}"), { ok: false, reason: "shape" });
  assert.deepEqual(check(makeRaw(), now, "https://other.example"), { ok: false, reason: "site" });
  assert.deepEqual(check(makeRaw({ at: "2026-12-29T10:59:59.999Z" })), {
    ok: false,
    reason: "too-old",
  });
  assert.deepEqual(check(makeRaw({ at: "2026-12-29T12:05:00.001Z" })), {
    ok: false,
    reason: "from-the-future",
  });
});

test("enforces the byte, entry, value, depth, and strict field limits", () => {
  const key = pair();
  const check = (value: unknown) => {
    const raw = JSON.stringify(value);
    return readMessage([key.publicKey], raw, signMessage(key.privateKey, raw), {
      sites: ["https://site.example"],
      now,
    });
  };
  const base = JSON.parse(makeRaw()) as Record<string, unknown>;
  assert.equal(check({ ...base, extra: true }).ok, false);
  assert.equal(check({ ...base, set: [] }).ok, false);
  assert.equal(
    check({ ...base, set: Array.from({ length: 21 }, () => (base["set"] as unknown[])[0]) }).ok,
    false,
  );
  assert.equal(
    check({ ...base, set: [{ repo: "nope", path: "x", value: 1, until: null }] }).ok,
    false,
  );
  assert.equal(
    check({ ...base, set: [{ repo: null, path: "x", value: "x".repeat(4097), until: null }] }).ok,
    false,
  );
  let deep: unknown = 1;
  for (let index = 0; index < 7; index += 1) deep = [deep];
  assert.equal(
    check({ ...base, set: [{ repo: null, path: "x", value: deep, until: null }] }).ok,
    false,
  );
  assert.equal(
    check({ ...base, set: [{ repo: null, path: "x", remove: true, value: 1, until: null }] }).ok,
    false,
  );
  assert.equal(check({ ...base, padding: "x".repeat(16 * 1024) }).ok, false);
});

test("accepts an order message and rejects malformed order entries or both message kinds", () => {
  const key = pair();
  const check = (value: unknown) => {
    const raw = JSON.stringify(value);
    return readMessage([key.publicKey], raw, signMessage(key.privateKey, raw), {
      sites: ["https://site.example"],
      now,
    });
  };
  const base = JSON.parse(makeRaw()) as Record<string, unknown>;
  const valid = {
    schema: 1,
    site: "https://site.example",
    id: "123e4567-e89b-42d3-a456-426614174000",
    account: "1001",
    at: "2026-12-29T12:00:00.000Z",
    revision: 4,
    order: [
      {
        repo: "octo-org/widgets",
        kind: "issue",
        number: 12,
        to: { kind: "position", position: 2 },
        seen: { kind: "next", position: null },
      },
    ],
  };
  assert.equal(check(valid).ok, true);
  assert.equal(check({ ...valid, set: (base["set"] as unknown[])[0] }).ok, false);
  assert.equal(check({ ...base, set: undefined }).ok, false);
  for (const patch of [
    { number: 0 },
    { kind: "thread" },
    { number: Number.MAX_SAFE_INTEGER + 1 },
    { repo: "bad" },
    { extra: true },
    { to: { kind: "position", position: 0 } },
    { to: { kind: "position", position: 1001 } },
    { to: { kind: "automatic", position: null } },
    { seen: { kind: "automatic", position: null } },
    { seen: { kind: "position", position: null } },
    { seen: { kind: "next", position: 1 } },
  ]) {
    assert.equal(check({ ...valid, order: [{ ...valid.order[0], ...patch }] }).ok, false);
  }
  assert.equal(
    check({ ...valid, order: Array.from({ length: 21 }, () => valid.order[0]) }).ok,
    false,
  );
});
