import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  awsCredentialsFromSecrets,
  createAwsParameterStoreProvider,
  createAwsSecretsManagerProvider,
  Secret,
} from "../../../src/secrets/index.js";
import type { AwsCredentials, CredentialSource } from "../../../src/secrets/index.js";
import { ScriptedFetch } from "../../fakes/secretFetch.js";
import type { ScriptedAnswer } from "../../fakes/secretFetch.js";
import { inventedValue } from "../../fakes/secrets.js";
import { assertRedirectsRefused, assertSilent, failure, reveal } from "./helpers.js";

const value = inventedValue("aws-value");
const secretKey = inventedValue("aws-key");
const now = (): Date => new Date("2026-01-02T03:04:05.000Z");

class FakeAwsCredentials implements CredentialSource<AwsCredentials> {
  invalidations = 0;
  constructor(private readonly rotate = false) {}
  get(): Promise<AwsCredentials> {
    const generation = this.rotate ? this.invalidations : 0;
    return Promise.resolve({
      accessKeyId: `INVENTEDKEYID${String(generation)}`,
      secretAccessKey: new Secret(`${secretKey}${String(generation)}`),
    });
  }
  invalidate(): void {
    this.invalidations += 1;
  }
}

function setup(answers: ScriptedAnswer[], credentials = new FakeAwsCredentials()) {
  const http = new ScriptedFetch(...answers);
  const options = { fetch: http.fetch, region: "eu-west-1", credentials, now };
  return {
    http,
    credentials,
    sm: createAwsSecretsManagerProvider(options),
    ssm: createAwsParameterStoreProvider(options),
  };
}

const awsError = (type: string, status = 400): ScriptedAnswer => ({
  status,
  json: { __type: type, message: `detail ${inventedValue("aws-body")}` },
});

describe("aws-sm provider", () => {
  it("sends a signed GetSecretValue call and returns the string", async () => {
    const { http, sm } = setup([
      { status: 200, json: { Name: "hail/forge", SecretString: value } },
    ]);
    assert.equal(sm.experimental, true);
    assert.equal(await reveal(sm, "aws-sm:hail/forge"), value);
    const request = http.only;
    assert.equal(request.method, "POST");
    assert.equal(request.url, "https://secretsmanager.eu-west-1.amazonaws.com/");
    assert.equal(request.headers["x-amz-target"], "secretsmanager.GetSecretValue");
    assert.equal(request.headers["content-type"], "application/x-amz-json-1.1");
    assert.equal(request.headers["x-amz-date"], "20260102T030405Z");
    assert.deepEqual(JSON.parse(request.body ?? ""), { SecretId: "hail/forge" });
    assert.match(
      request.headers["authorization"] ?? "",
      /^AWS4-HMAC-SHA256 Credential=INVENTEDKEYID0\/20260102\/eu-west-1\/secretsmanager\/aws4_request,SignedHeaders=content-type;host;x-amz-date;x-amz-target,Signature=[0-9a-f]{64}$/u,
    );
    assert.equal(JSON.stringify(request).includes(secretKey), false);
    assertRedirectsRefused(http);
  });

  it("extracts a field of a JSON secret and decodes a binary one", async () => {
    const json = JSON.stringify({ username: "hail", password: value, port: 5432 });
    const first = setup([{ status: 200, json: { SecretString: json } }]);
    assert.equal(await reveal(first.sm, "aws-sm:db#password"), value);
    const binary = setup([
      { status: 200, json: { SecretBinary: Buffer.from(value).toString("base64") } },
    ]);
    assert.equal(await reveal(binary.sm, "aws-sm:blob"), value);
  });

  it("uses the Region of a full ARN", async () => {
    const { http, sm } = setup([{ status: 200, json: { SecretString: value } }]);
    await reveal(sm, "aws-sm:arn:aws:secretsmanager:us-west-2:000000000000:secret:hail-AbCdEf");
    assert.equal(http.only.url, "https://secretsmanager.us-west-2.amazonaws.com/");
    assert.match(http.only.headers["authorization"] ?? "", /\/us-west-2\/secretsmanager\//u);
  });

  it("classifies failures by error type, since most arrive as HTTP 400", async () => {
    const cases: [ScriptedAnswer, string][] = [
      [awsError("ResourceNotFoundException"), "not-found"],
      [awsError("com.amazonaws.secretsmanager#AccessDeniedException"), "access-denied"],
      [awsError("ThrottlingException"), "unavailable"],
      [awsError("InternalServiceError", 500), "unavailable"],
      [awsError("InvalidRequestException"), "invalid"],
      [
        { status: 400, headers: { "x-amzn-ErrorType": "ResourceNotFoundException:http://x/" } },
        "not-found",
      ],
      [{ status: 503, text: "<html>" }, "unavailable"],
    ];
    for (const [answer, code] of cases) {
      const { sm } = setup([answer]);
      const error = await failure(sm, "aws-sm:hail/forge");
      assert.equal(error.code, code);
      assertSilent(error, inventedValue("aws-body"), secretKey);
    }
  });

  it("re-signs once with new credentials when the old ones expired", async () => {
    const rotating = new FakeAwsCredentials(true);
    const { http, sm } = setup(
      [awsError("ExpiredTokenException"), { status: 200, json: { SecretString: value } }],
      rotating,
    );
    assert.equal(await reveal(sm, "aws-sm:hail/forge"), value);
    assert.equal(rotating.invalidations, 1);
    assert.match(http.requests[1]?.headers["authorization"] ?? "", /Credential=INVENTEDKEYID1\//u);
  });

  it("does not repeat the call with unchanged credentials, and retries once at most", async () => {
    const fixed = setup([awsError("UnrecognizedClientException")]);
    assert.equal((await failure(fixed.sm, "aws-sm:x")).code, "access-denied");
    assert.equal(fixed.http.requests.length, 1);
    const rotating = setup(
      [awsError("ExpiredTokenException"), awsError("ExpiredTokenException")],
      new FakeAwsCredentials(true),
    );
    assert.equal((await failure(rotating.sm, "aws-sm:x")).code, "access-denied");
    assert.equal(rotating.http.requests.length, 2);
  });

  it("rejects unusable answers and sources", async () => {
    assert.equal(
      (await failure(setup([{ status: 200, json: {} }]).sm, "aws-sm:x")).code,
      "invalid",
    );
    assert.equal(
      (await failure(setup([{ status: 200, json: { SecretString: "plain" } }]).sm, "aws-sm:x#f"))
        .code,
      "invalid",
    );
    assert.equal(
      (await failure(setup([{ status: 200, json: { SecretString: "{}" } }]).sm, "aws-sm:x#f")).code,
      "not-found",
    );
    const none = setup([]);
    assert.equal((await failure(none.sm, "aws-sm:")).code, "invalid");
    assert.equal((await failure(none.sm, "aws-sm:x#")).code, "invalid");
    assert.equal(none.http.requests.length, 0);
  });
});

describe("aws-ssm provider", () => {
  it("sends a signed GetParameter call with decryption", async () => {
    const { http, ssm } = setup([
      {
        status: 200,
        json: { Parameter: { Name: "/hail/forge", Type: "SecureString", Value: value } },
      },
    ]);
    assert.equal(ssm.experimental, true);
    assert.equal(await reveal(ssm, "aws-ssm:/hail/forge:3"), value);
    assert.equal(http.only.url, "https://ssm.eu-west-1.amazonaws.com/");
    assert.equal(http.only.headers["x-amz-target"], "AmazonSSM.GetParameter");
    assert.deepEqual(JSON.parse(http.only.body ?? ""), {
      Name: "/hail/forge:3",
      WithDecryption: true,
    });
    assert.match(http.only.headers["authorization"] ?? "", /\/eu-west-1\/ssm\/aws4_request,/u);
  });

  it("maps a missing parameter and a malformed answer", async () => {
    assert.equal(
      (await failure(setup([awsError("ParameterNotFound")]).ssm, "aws-ssm:/x")).code,
      "not-found",
    );
    assert.equal(
      (await failure(setup([{ status: 200, json: { Parameter: {} } }]).ssm, "aws-ssm:/x")).code,
      "invalid",
    );
    assert.equal((await failure(setup([]).ssm, "aws-ssm:has space")).code, "invalid");
  });
});

describe("awsCredentialsFromSecrets", () => {
  it("resolves each part by name and invalidates them together", async () => {
    const invalidated: string[] = [];
    const source = awsCredentialsFromSecrets(
      {
        get: (name) => Promise.resolve(new Secret(`value-of-${name}`)),
        invalidate: (name) => invalidated.push(name),
      },
      { accessKeyId: "aws_id", secretAccessKey: "aws_key", sessionToken: "aws_session" },
    );
    const credentials = await source.get();
    assert.equal(credentials.accessKeyId, "value-of-aws_id");
    assert.equal(credentials.secretAccessKey.reveal(), "value-of-aws_key");
    assert.equal(credentials.sessionToken?.reveal(), "value-of-aws_session");
    source.invalidate();
    assert.deepEqual(invalidated, ["aws_id", "aws_key", "aws_session"]);
  });
});
