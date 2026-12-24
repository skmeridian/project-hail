import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseSecretDeclarations, parseSource, SecretError } from "../../src/secrets/index.js";
import { inventedValue } from "../fakes/secrets.js";

function invalid(section: unknown): string {
  try {
    parseSecretDeclarations(section);
  } catch (error) {
    assert.ok(error instanceof SecretError);
    assert.equal(error.code, "invalid");
    return error.message;
  }
  return assert.fail("expected the section to be rejected");
}

describe("parseSource", () => {
  it("splits at the first colon and lower-cases the scheme only", () => {
    assert.deepEqual(parseSource("ENV:Hail_Token"), { scheme: "env", locator: "Hail_Token" });
    assert.deepEqual(parseSource("file:C:\\secrets\\x"), {
      scheme: "file",
      locator: "C:\\secrets\\x",
    });
    assert.deepEqual(parseSource("aws-sm:a:b#c"), { scheme: "aws-sm", locator: "a:b#c" });
  });

  it("rejects text without a valid scheme", () => {
    assert.equal(parseSource("no scheme"), null);
    assert.equal(parseSource(":x"), null);
    assert.equal(parseSource("1x:y"), null);
  });
});

describe("parseSecretDeclarations", () => {
  it("accepts the short and the long form", () => {
    const parsed = parseSecretDeclarations({
      forge_token: "env:HAIL_FORGE_TOKEN",
      "webhook.secret": { source: " file:/run/secrets/webhook ", ttl: "10m" },
      model_key: {
        source: "exec:password-manager",
        command: ["pm", "read", "hail/model"],
        pass_env: ["PM_SESSION"],
        timeout: "5s",
      },
    });
    assert.deepEqual(parsed, [
      {
        name: "forge_token",
        source: "env:HAIL_FORGE_TOKEN",
        scheme: "env",
        locator: "HAIL_FORGE_TOKEN",
      },
      {
        name: "webhook.secret",
        source: "file:/run/secrets/webhook",
        scheme: "file",
        locator: "/run/secrets/webhook",
        ttlMs: 600_000,
      },
      {
        name: "model_key",
        source: "exec:password-manager",
        scheme: "exec",
        locator: "password-manager",
        command: ["pm", "read", "hail/model"],
        passEnv: ["PM_SESSION"],
        timeoutMs: 5_000,
      },
    ]);
  });

  it("treats a missing section as no secrets", () => {
    assert.deepEqual(parseSecretDeclarations(undefined), []);
    assert.deepEqual(parseSecretDeclarations(null), []);
  });

  it("rejects unknown keys, bad names, bad durations and misplaced exec options", () => {
    assert.match(invalid([]), /must be a mapping/u);
    assert.match(invalid({ a: { source: "env:A", extra: 1 } }), /secrets\.a: unknown key 'extra'/u);
    assert.match(invalid({ "9lives": "env:A" }), /must start with a letter/u);
    assert.match(invalid({ a: 7 }), /secrets\.a: must be a source/u);
    assert.match(invalid({ a: { ttl: "5m" } }), /source is required/u);
    assert.match(invalid({ a: { source: "env:A", ttl: "soon" } }), /ttl must be a duration/u);
    assert.match(invalid({ a: { source: "env:A", ttl: 5 } }), /ttl must be a duration/u);
    assert.match(invalid({ a: "exec:tool" }), /needs a command array/u);
    assert.match(invalid({ a: { source: "exec:tool", command: [] } }), /non-empty array/u);
    assert.match(invalid({ a: { source: "exec:tool", command: "pm read x" } }), /non-empty array/u);
    assert.match(invalid({ a: { source: "env:A", command: ["x"] } }), /only to an exec source/u);
    assert.match(
      invalid({ a: { source: "exec:t", command: ["x"], pass_env: ["A=B"] } }),
      /environment variable names/u,
    );
  });

  it("reports every problem at once", () => {
    const message = invalid({ a: 7, b: { source: "env:B", nope: true } });
    assert.match(message, /secrets\.a: /u);
    assert.match(message, /secrets\.b: /u);
  });

  it("never echoes what was written as a source", () => {
    const pasted = ["gh", "p_"].join("") + inventedValue("pasted", 36);
    const noScheme = invalid({ a: pasted });
    assert.equal(noScheme.includes(pasted), false);
    const asLocator = invalid({ a: `env:${pasted}` });
    assert.match(asLocator, /looks like a secret value/u);
    assert.equal(asLocator.includes(pasted), false);
  });
});
