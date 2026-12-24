import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { verifyGiteaSignature } from "../../../src/forge/gitea/webhookVerify.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const SECRET = "invented-webhook-secret";
const BODY = bytes('{"ref":"refs/heads/main"}');
// HMAC-SHA256 of BODY under SECRET, computed independently of the code under test.
const DIGEST = "b74efba6ad1292b2d1f65939a6b543e2758e84611794d337e7d0ae6f1aa0cc2f";

describe("gitea webhook signature", () => {
  it("accepts the published HMAC-SHA256 test vector", () => {
    const body = bytes("The quick brown fox jumps over the lazy dog");
    const digest = "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8";
    assert.equal(verifyGiteaSignature(body, { "x-gitea-signature": digest }, ["key"]), true);
  });

  it("accepts the bare hex digest under either product's header name", () => {
    assert.equal(verifyGiteaSignature(BODY, { "x-gitea-signature": DIGEST }, [SECRET]), true);
    assert.equal(verifyGiteaSignature(BODY, { "x-forgejo-signature": DIGEST }, [SECRET]), true);
    assert.equal(
      verifyGiteaSignature(BODY, { "x-gitea-signature": DIGEST.toUpperCase() }, [SECRET]),
      true,
    );
  });

  it("accepts the prefixed header only with its prefix", () => {
    assert.equal(
      verifyGiteaSignature(BODY, { "x-hub-signature-256": `sha256=${DIGEST}` }, [SECRET]),
      true,
    );
    assert.equal(verifyGiteaSignature(BODY, { "x-hub-signature-256": DIGEST }, [SECRET]), false);
    assert.equal(
      verifyGiteaSignature(BODY, { "x-gitea-signature": `sha256=${DIGEST}` }, [SECRET]),
      false,
    );
  });

  it("rejects a changed body, a wrong secret and a missing signature", () => {
    const changed = bytes('{"ref":"refs/heads/main" }');
    assert.equal(verifyGiteaSignature(changed, { "x-gitea-signature": DIGEST }, [SECRET]), false);
    assert.equal(verifyGiteaSignature(BODY, { "x-gitea-signature": DIGEST }, ["other"]), false);
    assert.equal(verifyGiteaSignature(BODY, {}, [SECRET]), false);
    assert.equal(verifyGiteaSignature(BODY, { "x-gitea-signature": undefined }, [SECRET]), false);
  });

  it("signs the raw bytes, so CRLF and LF bodies have different signatures", () => {
    const crlf = bytes('{"ref":\r\n"refs/heads/main"}');
    const digest = createHmac("sha256", SECRET).update(crlf).digest("hex");
    assert.equal(verifyGiteaSignature(crlf, { "x-gitea-signature": digest }, [SECRET]), true);
    const lf = bytes('{"ref":\n"refs/heads/main"}');
    assert.equal(verifyGiteaSignature(lf, { "x-gitea-signature": digest }, [SECRET]), false);
  });

  it("rejects malformed signatures without throwing", () => {
    for (const value of ["", "zz", DIGEST.slice(2), `${DIGEST}00`, "sha256=", "g".repeat(64)]) {
      assert.equal(verifyGiteaSignature(BODY, { "x-gitea-signature": value }, [SECRET]), false);
    }
  });

  it("fails closed without a usable secret", () => {
    const empty = createHmac("sha256", "").update(BODY).digest("hex");
    assert.equal(verifyGiteaSignature(BODY, { "x-gitea-signature": empty }, [""]), false);
    assert.equal(verifyGiteaSignature(BODY, { "x-gitea-signature": DIGEST }, []), false);
  });

  it("requires every signature header that is present to be valid", () => {
    const forged = "0".repeat(64);
    assert.equal(
      verifyGiteaSignature(
        BODY,
        { "x-gitea-signature": DIGEST, "x-hub-signature-256": `sha256=${forged}` },
        [SECRET],
      ),
      false,
    );
    assert.equal(
      verifyGiteaSignature(BODY, { "x-gitea-signature": DIGEST, "x-forgejo-signature": DIGEST }, [
        SECRET,
      ]),
      true,
    );
  });

  it("accepts any configured secret while one is being rotated", () => {
    const headers = { "x-gitea-signature": DIGEST };
    assert.equal(verifyGiteaSignature(BODY, headers, ["next-secret", SECRET]), true);
    assert.equal(verifyGiteaSignature(BODY, headers, ["next-secret", "older"]), false);
  });
});
