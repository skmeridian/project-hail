import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { findSecrets, looksLikeSecret, redact } from "../../src/util/redact.js";

// Secret-shaped fixtures are assembled at run time so that no literal in this
// file has the format of a real credential. All values are invented.
const filler = (n: number): string => "x9Yz".repeat(Math.ceil(n / 4)).slice(0, n);
const forgeToken = ["gh", "p_"].join("") + filler(36);
const patToken = ["gl", "pat-"].join("") + filler(24);
const vendorKey = ["s", "k-"].join("") + filler(40);
const jwt = [["ey", "J"].join("") + filler(12), filler(16), filler(20)].join(".");
const pem = [
  ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
  filler(64),
  filler(64),
  ["-----END ", "PRIVATE KEY-----"].join(""),
].join("\r\n");

describe("redact", () => {
  it("redacts tokens with well-known prefixes", () => {
    assert.equal(redact(`push with ${forgeToken} done`), "push with [REDACTED:token] done");
    assert.equal(
      redact(`a ${patToken}, b ${vendorKey}.`),
      "a [REDACTED:token], b [REDACTED:token].",
    );
  });

  it("redacts JWT-shaped values", () => {
    assert.equal(redact(`jwt=${jwt};`), "jwt=[REDACTED:jwt];");
    assert.equal(redact(`id-${jwt} a.${jwt}`), "id-[REDACTED:jwt] a.[REDACTED:jwt]");
  });

  it("redacts a JWT whose header holds a certificate chain", () => {
    const long = [["ey", "J"].join("") + filler(9_000), filler(16), filler(20)].join(".");
    assert.equal(redact(`jwt=${long};`), "jwt=[REDACTED:jwt];");
  });

  it("redacts a PEM private key block, including CRLF text", () => {
    assert.equal(redact(`key:\r\n${pem}\r\nend`), "key:\r\n[REDACTED:private-key]\r\nend");
  });

  it("redacts an unterminated private key to the end of the text", () => {
    const cut = pem.slice(0, pem.lastIndexOf("-----END"));
    assert.equal(redact(`before ${cut}`), "before [REDACTED:private-key]");
  });

  it("redacts authorization header values and keeps the scheme", () => {
    assert.equal(
      redact(`Authorization: Bearer ${filler(30)}`),
      "Authorization: Bearer [REDACTED:authorization]",
    );
    assert.equal(
      redact(`authorization: basic ${filler(12)}==`),
      "authorization: basic [REDACTED:authorization]",
    );
  });

  it("redacts passwords embedded in URLs and keeps the host", () => {
    assert.equal(
      redact(`clone https://hail-bot:${filler(10)}@forge.example/octo-org/widgets.git`),
      "clone https://hail-bot:[REDACTED:url-credentials]@forge.example/octo-org/widgets.git",
    );
    assert.equal(redact("https://forge.example:8443/a@b"), "https://forge.example:8443/a@b");
  });

  it("redacts long opaque values assigned to credential-like names", () => {
    assert.equal(redact(`API_KEY=${filler(32)}`), "API_KEY=[REDACTED:assigned-secret]");
    assert.equal(
      redact(`"client_secret": "${filler(24)}"`),
      '"client_secret": "[REDACTED:assigned-secret]"',
    );
    assert.equal(redact(`password: ${filler(20)}`), "password: [REDACTED:assigned-secret]");
  });

  it("leaves ordinary text alone", () => {
    for (const text of [
      "job.done thread=octo-org/widgets#12 head=0123456789abcdef0123456789abcdef01234567",
      "token_budget=120000",
      "the password is stored elsewhere",
      "keyboard: abcdefghijklmnopqrstuvwxyz",
      "see https://forge.example/octo-org/widgets/pull/12",
      "",
    ]) {
      assert.equal(redact(text), text);
      assert.deepEqual(findSecrets(text), []);
    }
  });

  it("is idempotent", () => {
    const text = [
      `Authorization: Bearer ${filler(30)}`,
      `https://u:${filler(9)}@h.example/x`,
      `SECRET_TOKEN="${filler(40)}"`,
      forgeToken,
      jwt,
      pem,
    ].join("\n");
    const once = redact(text);
    assert.equal(redact(once), once);
    assert.ok(!once.includes(filler(8)));
  });
});

describe("findSecrets", () => {
  it("returns sorted, non-overlapping spans that cover the secret", () => {
    const text = `token=${forgeToken} and ${jwt}`;
    const spans = findSecrets(text);
    assert.equal(spans.length, 2);
    const [first, second] = spans;
    assert.ok(first !== undefined && second !== undefined);
    assert.equal(text.slice(first.start, first.end), forgeToken);
    assert.equal(text.slice(second.start, second.end), jwt);
    assert.ok(first.end <= second.start);
  });
});

describe("looksLikeSecret", () => {
  it("flags credential-shaped values", () => {
    assert.equal(looksLikeSecret(forgeToken), true);
    assert.equal(looksLikeSecret(` ${jwt}\n`), true);
    assert.equal(looksLikeSecret(filler(40)), true);
  });

  it("does not flag references, names or digests", () => {
    for (const value of [
      "",
      "${env:HAIL_FORGE_TOKEN}",
      "file:/run/secrets/forge-token",
      "HAIL_API_KEY",
      "0123456789abcdef0123456789abcdef01234567",
      "octo-org/widgets",
      "a-perfectly-ordinary-lowercase-setting-value-1",
    ]) {
      assert.equal(looksLikeSecret(value), false, value);
    }
  });
});

describe("redact on hostile text", () => {
  it("leaves one unbroken run of millions of characters as it is", () => {
    const run = "a".repeat(8_000_000);
    for (const text of [run, `${run}.txt`, `${run}.aaaaaaaaa.aaaaaaaaa`, `x.${run}`]) {
      // Not assert.equal: it would print both texts.
      assert.ok(redact(text) === text);
    }
  });

  it("drops all of a text that the regex engine cannot search, and never throws", () => {
    const run = "a1".repeat(4_000_000);
    const header = ["ey", "J"].join("") + run;
    const starts = [
      ["gh", "p_"],
      ["s", "k-"],
      ["client_sec", "ret="],
      ["Authorization: Bea", "rer "],
    ];
    for (const text of [
      `${header}.${run}.${run}`,
      ...starts.map((start) => start.join("") + run),
    ]) {
      const clean = redact(`before ${text} after`);
      assert.ok(clean === "[REDACTED:unreadable]", clean.slice(0, 100));
      assert.ok(redact(clean) === clean);
      assert.equal(looksLikeSecret(text), true);
    }
  });

  it("takes time in proportion to the length, not to its square", () => {
    const start = `-${["ey", "J"].join("")}aaaaaaaaa`;
    const tails = ["", ".aaaaaaaa", ".aaaaaaaa.aaaaaaa", ".aaaaaaaa.aaaaaaaa"];
    const texts = ["key", "a.", start, `${start}.`, "-"].flatMap((unit) =>
      tails.map((tail) => [unit, unit.repeat(Math.ceil(100_000 / unit.length)) + tail] as const),
    );
    for (const [unit, text] of texts) {
      const began = performance.now();
      redact(text);
      // Well under a second; without a bound on the repeats it is most of a minute.
      assert.ok(performance.now() - began < 5_000, unit);
    }
  });
});
