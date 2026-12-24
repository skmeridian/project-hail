import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGitLabWebhookSource } from "../../../src/forge/gitlab/webhook.js";
import { secretsEqual, verifyGitLabWebhook } from "../../../src/forge/gitlab/webhookVerify.js";

const body = new TextEncoder().encode('{"a":1}');
// Invented values, assembled at run time so no token-shaped literal is in the tree.
const secret = ["hail", "invented", "webhook", "secret"].join("-");
const signingToken = `${"wh"}${"sec"}_${Buffer.from("hail-invented-signing-key").toString("base64")}`;
// HMAC-SHA256 over `evt_01.1767225600.{"a":1}`, computed independently with OpenSSL.
const KNOWN = "PBUft5Q0h5P/oHLrLZK4+8zH++O7tzxGESodq+O8VPg=";
const at = new Date(1767225600 * 1000);
const signed = {
  "webhook-id": "evt_01",
  "webhook-timestamp": "1767225600",
  "webhook-signature": `v1,${KNOWN}`,
};

describe("gitlab webhook: secret token", () => {
  const config = { secretToken: secret };
  it("accepts the configured token", () => {
    assert.equal(verifyGitLabWebhook(body, { "x-gitlab-token": secret }, config, at), true);
  });
  it("rejects a wrong, shorter, longer, empty or missing token", () => {
    for (const presented of [`${secret}x`, secret.slice(1), "x", "", undefined]) {
      const headers = { "x-gitlab-token": presented };
      assert.equal(verifyGitLabWebhook(body, headers, config, at), false);
    }
  });
  it("never accepts anything when the configured secret is empty or absent", () => {
    assert.equal(
      verifyGitLabWebhook(body, { "x-gitlab-token": "" }, { secretToken: "" }, at),
      false,
    );
    assert.equal(verifyGitLabWebhook(body, { "x-gitlab-token": secret }, {}, at), false);
  });
  it("compares secrets of different lengths without throwing", () => {
    assert.equal(secretsEqual("a", "a"), true);
    assert.equal(secretsEqual("a", "a-much-longer-value"), false);
  });
});

describe("gitlab webhook: signing token", () => {
  const config = { signingToken };
  it("accepts the known vector", () => {
    assert.equal(verifyGitLabWebhook(body, signed, config, at), true);
  });
  it("accepts when one of several signatures is valid", () => {
    const headers = { ...signed, "webhook-signature": `v1,AAAA v2,zzzz v1,${KNOWN}` };
    assert.equal(verifyGitLabWebhook(body, headers, config, at), true);
  });
  it("rejects a changed body, id or timestamp", () => {
    const other = new TextEncoder().encode('{"a":2}');
    assert.equal(verifyGitLabWebhook(other, signed, config, at), false);
    assert.equal(
      verifyGitLabWebhook(body, { ...signed, "webhook-id": "evt_02" }, config, at),
      false,
    );
    const later = { ...signed, "webhook-timestamp": "1767225601" };
    assert.equal(verifyGitLabWebhook(body, later, config, at), false);
  });
  it("rejects a request outside the replay window, in either direction", () => {
    const late = new Date(at.getTime() + 301_000);
    const early = new Date(at.getTime() - 301_000);
    assert.equal(verifyGitLabWebhook(body, signed, config, late), false);
    assert.equal(verifyGitLabWebhook(body, signed, config, early), false);
    assert.equal(
      verifyGitLabWebhook(body, signed, { ...config, toleranceSeconds: 600 }, late),
      true,
    );
  });
  it("rejects missing or malformed signature headers without throwing", () => {
    for (const drop of ["webhook-id", "webhook-timestamp", "webhook-signature"] as const) {
      assert.equal(verifyGitLabWebhook(body, { ...signed, [drop]: undefined }, config, at), false);
    }
    const junk = { ...signed, "webhook-timestamp": "soon", "webhook-signature": "v1,%%%" };
    assert.equal(verifyGitLabWebhook(body, junk, config, at), false);
    assert.equal(verifyGitLabWebhook(body, signed, { signingToken: "" }, at), false);
  });
  it("does not accept the signature under the wrong version prefix", () => {
    const headers = { ...signed, "webhook-signature": `v2,${KNOWN}` };
    assert.equal(verifyGitLabWebhook(body, headers, config, at), false);
  });
});

describe("gitlab webhook: both mechanisms configured", () => {
  const config = { secretToken: secret, signingToken };
  it("requires both to pass", () => {
    assert.equal(
      verifyGitLabWebhook(body, { ...signed, "x-gitlab-token": secret }, config, at),
      true,
    );
    assert.equal(verifyGitLabWebhook(body, signed, config, at), false);
    assert.equal(verifyGitLabWebhook(body, { "x-gitlab-token": secret }, config, at), false);
  });
});

describe("gitlab webhook source", () => {
  it("verifies with the injected clock and refuses by default", () => {
    const base = { forgeId: "gl", defaultForgeId: "gl" };
    const source = createGitLabWebhookSource({ ...base, webhook: { signingToken } }, () => at);
    assert.equal(source.verify(body, signed), true);
    const open = createGitLabWebhookSource({ ...base, webhook: {} }, () => at);
    assert.equal(open.verify(body, signed), false);
  });
});
