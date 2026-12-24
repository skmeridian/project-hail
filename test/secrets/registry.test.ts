import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SECRET_PLACEHOLDER, SecretValueRegistry } from "../../src/secrets/index.js";
import { inventedValue } from "../fakes/secrets.js";

describe("SecretValueRegistry", () => {
  const value = `${inventedValue("registry", 24)}+/ ?`;

  it("removes a registered value and its common encodings", () => {
    const registry = new SecretValueRegistry();
    registry.register(value);
    const b64 = Buffer.from(value, "utf8").toString("base64");
    const text = [
      `plain ${value}`,
      `header Basic ${b64}`,
      `url ?key=${encodeURIComponent(value)}`,
      `b64url ${Buffer.from(value, "utf8").toString("base64url")}`,
    ].join("\n");
    const scrubbed = registry.scrub(text);
    assert.equal(scrubbed.includes(value), false);
    assert.equal(scrubbed.includes(b64), false);
    assert.equal(scrubbed.includes(encodeURIComponent(value)), false);
    assert.equal(scrubbed.split(SECRET_PLACEHOLDER).length - 1, 4);
    assert.equal(registry.scrub(scrubbed), scrubbed);
  });

  it("replaces the longer of two overlapping values whole", () => {
    const registry = new SecretValueRegistry();
    const short = inventedValue("overlap", 12);
    registry.register(short);
    registry.register(`${short}${inventedValue("tail", 12)}`);
    assert.equal(
      registry.scrub(`x ${short}${inventedValue("tail", 12)} y`),
      `x ${SECRET_PLACEHOLDER} y`,
    );
  });

  it("removes each line of a multi-line value but keeps public boundary lines", () => {
    const registry = new SecretValueRegistry();
    const lines = [inventedValue("line-a", 48), inventedValue("line-b", 48)];
    const begin = ["-----BEGIN ", "INVENTED BLOCK-----"].join("");
    registry.register([begin, ...lines, "-----END-----"].join("\r\n"));
    const scrubbed = registry.scrub(`log: ${lines[1] ?? ""} / ${begin}`);
    assert.equal(scrubbed, `log: ${SECRET_PLACEHOLDER} / ${begin}`);
  });

  it("ignores values too short to redact safely", () => {
    const registry = new SecretValueRegistry();
    registry.register("ab");
    registry.register("");
    assert.equal(registry.size, 0);
    assert.equal(registry.scrub("about a cab"), "about a cab");
  });
});
