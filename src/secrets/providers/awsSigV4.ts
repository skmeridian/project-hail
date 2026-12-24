import { createHash, createHmac } from "node:crypto";

import type { Secret } from "../secret.js";

/** AWS credentials. The secret parts stay wrapped until the moment of signing. */
export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: Secret;
  /** Present for temporary credentials. */
  readonly sessionToken?: Secret;
}

/** One request to sign. */
export interface AwsSigningInput {
  readonly method: string;
  /** The absolute URL, including any query string. */
  readonly url: string;
  /** Headers to send and sign. `host` and `x-amz-date` are added; do not pass them. */
  readonly headers: Readonly<Record<string, string>>;
  /** The exact body bytes as text; empty for no body. */
  readonly body: string;
  /** The service code used in the credential scope, for example `secretsmanager`. */
  readonly service: string;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly now: Date;
}

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hmac = (key: Buffer | string, text: string): Buffer =>
  createHmac("sha256", key).update(text, "utf8").digest();

/** URI-encodes every byte except the unreserved characters `A-Z a-z 0-9 - . _ ~`, with upper-case hex. */
export function awsUriEncode(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(url: URL): string {
  const pairs: [string, string][] = [];
  const raw = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  for (const part of raw === "" ? [] : raw.split("&")) {
    const at = part.indexOf("=");
    const decode = (text: string): string => decodeURIComponent(text.replace(/\+/gu, " "));
    const key = decode(at < 0 ? part : part.slice(0, at));
    const value = at < 0 ? "" : decode(part.slice(at + 1));
    pairs.push([awsUriEncode(key), awsUriEncode(value)]);
  }
  pairs.sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
  );
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function canonicalPath(url: URL): string {
  const path = url.pathname === "" ? "/" : url.pathname;
  return path
    .split("/")
    .map((segment) => awsUriEncode(decodeURIComponent(segment)))
    .join("/");
}

/**
 * Signs a request with AWS Signature Version 4 and returns every header to
 * send: the caller's headers plus `host`, `x-amz-date`, `x-amz-security-token`
 * (for temporary credentials) and `Authorization`. Pure: the clock is an
 * input, and the only cryptography is `node:crypto`.
 *
 * Follows https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html:
 * canonical request, string to sign, derived signing key, hex signature.
 * Every header passed in is signed.
 *
 * Invariant: the secret access key is revealed only inside this function, to
 * seed the key derivation, and appears in nothing it returns.
 */
export function signAwsRequest(input: AwsSigningInput): Record<string, string> {
  const url = new URL(input.url);
  const amzDate = input.now
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
  const date = amzDate.slice(0, 8);

  const headers = new Map<string, string>();
  for (const [key, value] of Object.entries(input.headers)) {
    headers.set(key.toLowerCase(), value.trim().replace(/\s+/gu, " "));
  }
  headers.set("host", url.host);
  headers.set("x-amz-date", amzDate);
  if (input.credentials.sessionToken !== undefined) {
    headers.set("x-amz-security-token", input.credentials.sessionToken.reveal());
  }
  const names = [...headers.keys()].sort();
  const canonicalHeaders = names.map((key) => `${key}:${headers.get(key) ?? ""}\n`).join("");
  const signedHeaders = names.join(";");
  const payloadHash = headers.get("x-amz-content-sha256") ?? sha256Hex(input.body);

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(url),
    canonicalQuery(url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

  const dateKey = hmac(`AWS4${input.credentials.secretAccessKey.reveal()}`, date);
  const signingKey = hmac(hmac(hmac(dateKey, input.region), input.service), "aws4_request");
  const signature = hmac(signingKey, stringToSign).toString("hex");

  const out: Record<string, string> = {};
  for (const [key, value] of headers) {
    if (key !== "host") out[key] = value;
  }
  out["authorization"] =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return out;
}
