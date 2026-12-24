import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretErrorCode, SecretProvider, SecretRequest } from "../types.js";
import { signAwsRequest } from "./awsSigV4.js";
import type { AwsCredentials } from "./awsSigV4.js";
import { asRecord, badAnswer, base64ToText, httpFailure, secretHttp } from "./http.js";
import type { CredentialSource, SecretFetch, SecretHttpResponse, SecretLookup } from "./http.js";

/** What the two AWS providers need. */
export interface AwsProviderOptions {
  readonly fetch: SecretFetch;
  /** The Region to call, for example `eu-west-1`. A full ARN in the source overrides it. */
  readonly region: string;
  readonly credentials: CredentialSource<AwsCredentials>;
  readonly now: () => Date;
  /** Overrides the endpoint (a VPC endpoint, another partition). Default `https://<service>.<region>.amazonaws.com`. */
  readonly endpoint?: string;
}

/**
 * AWS credentials taken from declared secrets (typically `env:` sources for
 * the standard AWS variables, which every AWS compute platform can provide).
 * The access key id is resolved like the rest so that all three rotate together.
 */
export function awsCredentialsFromSecrets(
  lookup: SecretLookup,
  names: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
): CredentialSource<AwsCredentials> {
  return {
    async get(signal?: AbortSignal): Promise<AwsCredentials> {
      const accessKeyId = (await lookup.get(names.accessKeyId, signal)).reveal();
      const secretAccessKey = await lookup.get(names.secretAccessKey, signal);
      if (names.sessionToken === undefined) return { accessKeyId, secretAccessKey };
      return {
        accessKeyId,
        secretAccessKey,
        sessionToken: await lookup.get(names.sessionToken, signal),
      };
    },
    invalidate(): void {
      lookup.invalidate(names.accessKeyId);
      lookup.invalidate(names.secretAccessKey);
      if (names.sessionToken !== undefined) lookup.invalidate(names.sessionToken);
    },
  };
}

/** Error types that mean the signing credentials themselves were rejected or have expired. */
const CREDENTIAL_ERRORS: readonly string[] = [
  "ExpiredTokenException",
  "ExpiredToken",
  "UnrecognizedClientException",
  "InvalidClientTokenId",
  "InvalidSignatureException",
  "IncompleteSignature",
  "MissingAuthenticationToken",
  "RequestExpired",
];
const DENIED_ERRORS: readonly string[] = [
  "AccessDeniedException",
  "NotAuthorized",
  "OptInRequired",
];
const MISSING_ERRORS: readonly string[] = [
  "ResourceNotFoundException",
  "ParameterNotFound",
  "ParameterVersionNotFound",
];
const BUSY_ERRORS: readonly string[] = [
  "ThrottlingException",
  "Throttling",
  "InternalServiceError",
  "InternalServerError",
  "InternalFailure",
  "ServiceUnavailable",
];

/**
 * The error type of an AWS JSON-protocol failure: the `__type` member of the
 * body or the `x-amzn-errortype` header, without any namespace prefix or
 * trailing detail. Most failures arrive as HTTP 400, so the type is what
 * tells them apart.
 */
export function awsErrorType(response: SecretHttpResponse): string {
  const fromBody = asRecord(response.json)?.["__type"];
  const raw = typeof fromBody === "string" ? fromBody : (response.header("x-amzn-errortype") ?? "");
  const afterHash = raw.slice(raw.lastIndexOf("#") + 1);
  return (afterHash.split(":")[0] ?? "").trim();
}

function awsFailureCode(response: SecretHttpResponse): SecretErrorCode {
  const type = awsErrorType(response);
  if (MISSING_ERRORS.includes(type)) return "not-found";
  if (CREDENTIAL_ERRORS.includes(type) || DENIED_ERRORS.includes(type)) return "access-denied";
  if (BUSY_ERRORS.includes(type) || response.status >= 500 || response.status === 429) {
    return "unavailable";
  }
  return response.status === 403 ? "access-denied" : "invalid";
}

/** The Region inside an ARN, or undefined when the identifier is not an ARN. */
function arnRegion(id: string): string | undefined {
  const parts = id.split(":");
  return parts[0] === "arn" && parts.length >= 6 && (parts[3] ?? "") !== "" ? parts[3] : undefined;
}

function sameCredentials(a: AwsCredentials, b: AwsCredentials): boolean {
  const tokensMatch =
    a.sessionToken === undefined || b.sessionToken === undefined
      ? a.sessionToken === b.sessionToken
      : a.sessionToken.equals(b.sessionToken);
  return (
    a.accessKeyId === b.accessKeyId && a.secretAccessKey.equals(b.secretAccessKey) && tokensMatch
  );
}

interface AwsCall {
  readonly service: string;
  readonly target: string;
  readonly id: string;
  readonly body: Record<string, unknown>;
  readonly label: string;
}

/**
 * One signed AWS JSON 1.1 call, with a single retry on fresh credentials when
 * the service says the ones used were rejected or have expired.
 */
async function awsJsonCall(
  options: AwsProviderOptions,
  call: AwsCall,
  request: SecretRequest,
): Promise<Record<string, unknown>> {
  const { name } = request.declaration;
  const region = arnRegion(call.id) ?? options.region;
  if (!/^[a-z0-9-]+$/u.test(region)) {
    throw new SecretError("invalid", `secret '${name}': the AWS Region is not valid`, name);
  }
  const url = options.endpoint ?? `https://${call.service}.${region}.amazonaws.com/`;
  const body = JSON.stringify(call.body);
  const send = async (credentials: AwsCredentials): Promise<SecretHttpResponse> =>
    secretHttp(
      options.fetch,
      {
        method: "POST",
        url,
        headers: signAwsRequest({
          method: "POST",
          url,
          headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": call.target },
          body,
          service: call.service,
          region,
          credentials,
          now: options.now(),
        }),
        body,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
      name,
      call.label,
    );
  const first = await options.credentials.get(request.signal);
  let response = await send(first);
  if (response.status !== 200 && CREDENTIAL_ERRORS.includes(awsErrorType(response))) {
    options.credentials.invalidate();
    const second = await options.credentials.get(request.signal);
    // Signing again with the very same credentials cannot give a different answer.
    if (!sameCredentials(first, second)) response = await send(second);
  }
  if (response.status !== 200) {
    throw httpFailure(name, call.label, response.status, awsFailureCode(response));
  }
  const answer = asRecord(response.json);
  if (answer === undefined) throw badAnswer(name, call.label, "sent an answer that is not JSON");
  return answer;
}

/** Splits `<id>[#<field>]` at the last `#`. */
function splitField(locator: string): { id: string; field: string | undefined } {
  const hash = locator.lastIndexOf("#");
  return hash < 0
    ? { id: locator, field: undefined }
    : { id: locator.slice(0, hash), field: locator.slice(hash + 1) };
}

/**
 * `aws-sm:<name-or-arn>[#<json-field>]` — a secret in AWS Secrets Manager,
 * read with a SigV4-signed `GetSecretValue` call. **Experimental:** written
 * from the API documentation and not yet verified against the live service.
 *
 * Request: `POST https://secretsmanager.<region>.amazonaws.com/` with
 * `X-Amz-Target: secretsmanager.GetSecretValue`, content type
 * `application/x-amz-json-1.1` and body `{"SecretId": …}`. The value is
 * `SecretString`, or `SecretBinary` (base64) when it decodes to text. With
 * `#field`, the string is parsed as JSON and that member is returned.
 * See https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html
 *
 * Invariants: the signing key never leaves the signer; no part of a response
 * body appears in an error; at most one retry, and only for rejected
 * credentials.
 */
export function createAwsSecretsManagerProvider(options: AwsProviderOptions): SecretProvider {
  const label = "AWS Secrets Manager";
  return {
    scheme: "aws-sm",
    experimental: true,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      const { id, field } = splitField(locator);
      if (id === "" || field === "") {
        throw new SecretError(
          "invalid",
          `secret '${name}': an aws-sm source has the form aws-sm:<name-or-arn>[#<field>]`,
          name,
        );
      }
      const answer = await awsJsonCall(
        options,
        {
          service: "secretsmanager",
          target: "secretsmanager.GetSecretValue",
          id,
          body: { SecretId: id },
          label,
        },
        request,
      );
      let value: string | null = null;
      if (typeof answer["SecretString"] === "string") value = answer["SecretString"];
      else if (typeof answer["SecretBinary"] === "string")
        value = base64ToText(answer["SecretBinary"]);
      if (value === null) throw badAnswer(name, label, "returned no text value");
      if (field === undefined) return { secret: new Secret(value) };
      let parsed: unknown;
      try {
        parsed = JSON.parse(value) as unknown;
      } catch {
        throw badAnswer(
          name,
          label,
          "returned a value that is not JSON, but a field was asked for",
        );
      }
      const members = asRecord(parsed);
      if (members === undefined || !Object.hasOwn(members, field)) {
        throw new SecretError(
          "not-found",
          `secret '${name}': the AWS secret has no such field`,
          name,
        );
      }
      const member = members[field];
      if (typeof member !== "string")
        throw badAnswer(name, label, "returned a field that is not a string");
      return { secret: new Secret(member) };
    },
  };
}

/**
 * `aws-ssm:<parameter-name-or-arn>` — a parameter in AWS Systems Manager
 * Parameter Store, read with a SigV4-signed `GetParameter` call with
 * decryption. **Experimental:** written from the API documentation and not
 * yet verified against the live service.
 *
 * Request: `POST https://ssm.<region>.amazonaws.com/` with
 * `X-Amz-Target: AmazonSSM.GetParameter` and body
 * `{"Name": …, "WithDecryption": true}`; the value is `Parameter.Value`.
 * A `name:version` or `name:label` selector is passed through as written.
 * See https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_GetParameter.html
 *
 * Invariants: as for the Secrets Manager provider.
 */
export function createAwsParameterStoreProvider(options: AwsProviderOptions): SecretProvider {
  const label = "AWS Parameter Store";
  return {
    scheme: "aws-ssm",
    experimental: true,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      if (locator === "" || /\s/u.test(locator)) {
        throw new SecretError(
          "invalid",
          `secret '${name}': an aws-ssm source has the form aws-ssm:<parameter-name>`,
          name,
        );
      }
      const answer = await awsJsonCall(
        options,
        {
          service: "ssm",
          target: "AmazonSSM.GetParameter",
          id: locator,
          body: { Name: locator, WithDecryption: true },
          label,
        },
        request,
      );
      const value = asRecord(answer["Parameter"])?.["Value"];
      if (typeof value !== "string") throw badAnswer(name, label, "returned no parameter value");
      return { secret: new Secret(value) };
    },
  };
}
