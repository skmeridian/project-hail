import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertWebhookSecrets, secretsEqual } from "../../../src/forge/azure-devops/webhookAuth.js";
import {
  verifyAdoWebhook,
  webhookAuthKindOf,
} from "../../../src/forge/azure-devops/webhookAuth.js";

const PASSWORD = "an-invented-hook-password";
const HEADER_VALUE = "an-invented-header-secret";
const basic = { username: "hail", password: PASSWORD };
const header = { name: "X-Hail-Hook-Secret", value: HEADER_VALUE };

function basicHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

describe("azure devops webhook authentication", () => {
  it("accepts the configured basic credentials", () => {
    assert.equal(
      verifyAdoWebhook({ basic }, { authorization: basicHeader("hail", PASSWORD) }),
      true,
    );
    assert.equal(
      verifyAdoWebhook(
        { basic },
        { authorization: `basic  ${basicHeader("hail", PASSWORD).slice(6)}` },
      ),
      true,
    );
  });

  it("rejects wrong, missing and malformed basic credentials", () => {
    const cases: (string | undefined)[] = [
      undefined,
      "",
      basicHeader("hail", `${PASSWORD}x`),
      basicHeader("hail", PASSWORD.slice(0, -1)),
      basicHeader("other", PASSWORD),
      basicHeader("hail", ""),
      `Bearer ${Buffer.from(`hail:${PASSWORD}`).toString("base64")}`,
      Buffer.from(`hail:${PASSWORD}`).toString("base64"),
      "Basic !!!not-base64!!!",
    ];
    for (const authorization of cases) {
      assert.equal(verifyAdoWebhook({ basic }, { authorization }), false, String(authorization));
    }
  });

  it("accepts and rejects the secret header, whatever the configured letter case", () => {
    assert.equal(verifyAdoWebhook({ header }, { "x-hail-hook-secret": HEADER_VALUE }), true);
    assert.equal(verifyAdoWebhook({ header }, { "x-hail-hook-secret": `${HEADER_VALUE} ` }), false);
    assert.equal(verifyAdoWebhook({ header }, { "x-hail-hook-secret": "" }), false);
    assert.equal(verifyAdoWebhook({ header }, {}), false);
    assert.equal(
      verifyAdoWebhook({ header }, { authorization: basicHeader("hail", PASSWORD) }),
      false,
    );
  });

  it("requires every configured mechanism when both are set", () => {
    const both = { basic, header };
    const good = {
      authorization: basicHeader("hail", PASSWORD),
      "x-hail-hook-secret": HEADER_VALUE,
    };
    assert.equal(verifyAdoWebhook(both, good), true);
    assert.equal(verifyAdoWebhook(both, { authorization: good.authorization }), false);
    assert.equal(verifyAdoWebhook(both, { "x-hail-hook-secret": HEADER_VALUE }), false);
    assert.equal(verifyAdoWebhook(both, { ...good, "x-hail-hook-secret": "wrong" }), false);
  });

  it("never accepts when nothing is configured", () => {
    assert.equal(verifyAdoWebhook({}, { authorization: basicHeader("", "") }), false);
  });

  it("refuses to start without a mechanism or with a weak secret", () => {
    assert.throws(() => assertWebhookSecrets({}), TypeError);
    assert.throws(
      () => assertWebhookSecrets({ basic: { username: "hail", password: "short" } }),
      TypeError,
    );
    assert.throws(
      () => assertWebhookSecrets({ basic: { username: "a:b", password: PASSWORD } }),
      TypeError,
    );
    assert.throws(
      () => assertWebhookSecrets({ header: { name: "x-secret", value: "short" } }),
      TypeError,
    );
    assert.throws(
      () => assertWebhookSecrets({ header: { name: "bad name", value: HEADER_VALUE } }),
      TypeError,
    );
    assert.doesNotThrow(() => assertWebhookSecrets({ basic, header }));
  });

  it("compares secrets of different lengths without throwing", () => {
    assert.equal(secretsEqual("a", "a".repeat(500)), false);
    assert.equal(secretsEqual("", ""), true);
    assert.equal(secretsEqual("same-value", "same-value"), true);
  });

  it("names the mechanism for the capability table", () => {
    assert.equal(webhookAuthKindOf({ basic }), "basic-auth");
    assert.equal(webhookAuthKindOf({ header }), "token-header");
    assert.equal(webhookAuthKindOf({ basic, header }), "basic-auth");
  });
});
