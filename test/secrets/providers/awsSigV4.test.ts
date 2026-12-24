import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { awsUriEncode, Secret, signAwsRequest } from "../../../src/secrets/index.js";
import type { AwsSigningInput } from "../../../src/secrets/index.js";
import { inventedValue } from "../../fakes/secrets.js";

// The example credentials and expected signatures below are the ones AWS
// publishes in its Signature Version 4 examples for Amazon S3
// (https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html).
// They are documentation values, not credentials for any account. They are
// assembled from parts so no credential-shaped literal sits in this file.
const exampleKeyId = ["AKIAIOSFODNN7", "EXAMPLE"].join("");
const exampleSecret = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
const emptyBodyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function published(url: string, headers: Record<string, string>): AwsSigningInput {
  return {
    method: "GET",
    url,
    headers: { ...headers, "x-amz-content-sha256": emptyBodyHash },
    body: "",
    service: "s3",
    region: "us-east-1",
    credentials: { accessKeyId: exampleKeyId, secretAccessKey: new Secret(exampleSecret) },
    now: new Date("2013-05-24T00:00:00.000Z"),
  };
}

const prefix = `AWS4-HMAC-SHA256 Credential=${exampleKeyId}/20130524/us-east-1/s3/aws4_request,`;

describe("signAwsRequest", () => {
  it("reproduces the published signature for a GET with a signed range header", () => {
    const signed = signAwsRequest(
      published("https://examplebucket.s3.amazonaws.com/test.txt", { Range: "bytes=0-9" }),
    );
    assert.equal(
      signed["authorization"],
      `${prefix}SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`,
    );
    assert.equal(signed["x-amz-date"], "20130524T000000Z");
    assert.equal(signed["range"], "bytes=0-9");
    assert.equal(Object.hasOwn(signed, "host"), false);
  });

  it("reproduces the published signature for a query parameter without a value", () => {
    const signed = signAwsRequest(
      published("https://examplebucket.s3.amazonaws.com/?lifecycle", {}),
    );
    assert.equal(
      signed["authorization"],
      `${prefix}SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543`,
    );
  });

  it("reproduces the published signature for sorted query parameters", () => {
    const expected = `${prefix}SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7`;
    const inOrder = published("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", {});
    const reversed = published("https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2", {});
    assert.equal(signAwsRequest(inOrder)["authorization"], expected);
    assert.equal(signAwsRequest(reversed)["authorization"], expected);
  });

  it("signs the session token of temporary credentials and never returns the secret key", () => {
    const secretKey = inventedValue("aws-secret");
    const sessionToken = inventedValue("aws-session", 80);
    const input: AwsSigningInput = {
      method: "POST",
      url: "https://secretsmanager.eu-west-1.amazonaws.com/",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "secretsmanager.GetSecretValue",
      },
      body: JSON.stringify({ SecretId: "hail/forge" }),
      service: "secretsmanager",
      region: "eu-west-1",
      credentials: {
        accessKeyId: "INVENTEDKEYID",
        secretAccessKey: new Secret(secretKey),
        sessionToken: new Secret(sessionToken),
      },
      now: new Date("2026-01-02T03:04:05.678Z"),
    };
    const signed = signAwsRequest(input);
    assert.equal(signed["x-amz-security-token"], sessionToken);
    assert.equal(signed["x-amz-date"], "20260102T030405Z");
    assert.match(
      signed["authorization"] ?? "",
      /^AWS4-HMAC-SHA256 Credential=INVENTEDKEYID\/20260102\/eu-west-1\/secretsmanager\/aws4_request,SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target,Signature=[0-9a-f]{64}$/u,
    );
    assert.equal(JSON.stringify(signed).includes(secretKey), false);
    // The signature covers the body, the time and the key.
    const other = (change: Partial<AwsSigningInput>): string | undefined =>
      signAwsRequest({ ...input, ...change })["authorization"];
    assert.notEqual(other({ body: "{}" }), signed["authorization"]);
    assert.notEqual(other({ now: new Date("2026-01-02T03:04:06.000Z") }), signed["authorization"]);
    assert.equal(other({}), signed["authorization"]);
  });

  it("encodes every reserved byte with upper-case hex", () => {
    assert.equal(awsUriEncode("a b/c*d'(e)!~-._é"), "a%20b%2Fc%2Ad%27%28e%29%21~-._%C3%A9");
  });
});
