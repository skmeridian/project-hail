import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { signGitHubBody, verifyGitHubSignature } from "../../../src/forge/github/signature.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

// The test vector GitHub publishes in "Validating webhook deliveries".
const DOC_SECRET = "It's a Secret to Everybody";
const DOC_BODY = bytes("Hello, World!");
const DOC_SIGNATURE = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

describe("verifyGitHubSignature", () => {
  it("accepts the documented test vector", () => {
    assert.equal(verifyGitHubSignature(DOC_BODY, DOC_SIGNATURE, [DOC_SECRET]), true);
    assert.equal(signGitHubBody(DOC_BODY, DOC_SECRET), DOC_SIGNATURE);
  });

  it("accepts an upper-case hex digest", () => {
    const upper = `sha256=${DOC_SIGNATURE.slice(7).toUpperCase()}`;
    assert.equal(verifyGitHubSignature(DOC_BODY, upper, [DOC_SECRET]), true);
  });

  it("rejects a body that differs by one byte", () => {
    assert.equal(verifyGitHubSignature(bytes("Hello, World?"), DOC_SIGNATURE, [DOC_SECRET]), false);
  });

  it("rejects the wrong secret", () => {
    assert.equal(verifyGitHubSignature(DOC_BODY, DOC_SIGNATURE, ["another secret"]), false);
  });

  it("signs the raw bytes, so re-serialised JSON does not verify", () => {
    const raw = bytes('{"a": 1,\r\n "b": 2}');
    const signature = signGitHubBody(raw, "s3");
    const reserialised = bytes(JSON.stringify(JSON.parse(new TextDecoder().decode(raw))));
    assert.equal(verifyGitHubSignature(raw, signature, ["s3"]), true);
    assert.equal(verifyGitHubSignature(reserialised, signature, ["s3"]), false);
  });

  it("accepts any configured secret during a rotation", () => {
    assert.equal(verifyGitHubSignature(DOC_BODY, DOC_SIGNATURE, ["new one", DOC_SECRET]), true);
  });

  it("fails closed on a missing or malformed header and never throws", () => {
    const digest = DOC_SIGNATURE.slice(7);
    const bad = [
      undefined,
      "",
      digest,
      `sha1=${digest.slice(0, 40)}`,
      `sha256=${digest.slice(0, 62)}`,
      `sha256=${digest}00`,
      `sha256=${"z".repeat(64)}`,
    ];
    for (const header of bad) {
      assert.equal(verifyGitHubSignature(DOC_BODY, header, [DOC_SECRET]), false);
    }
  });

  it("fails closed with no secret or an empty secret", () => {
    assert.equal(verifyGitHubSignature(DOC_BODY, DOC_SIGNATURE, []), false);
    const emptyKeyed = signGitHubBody(DOC_BODY, "");
    assert.equal(verifyGitHubSignature(DOC_BODY, emptyKeyed, [""]), false);
  });
});
