import { createSign } from "node:crypto";

import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretProvider, SecretRequest } from "../types.js";
import {
  asRecord,
  badAnswer,
  base64ToText,
  cachedTokenSource,
  httpFailure,
  readTokenAnswer,
  secretHttp,
  withTokenRetry,
} from "./http.js";
import type { IssuedToken, SecretFetch, TokenCacheOptions, TokenSource } from "./http.js";

const TOKEN_SERVICE = "the Google token service";
const TOKEN_NAME = "(google token)";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

let crcTable: Uint32Array | undefined;

/**
 * CRC-32C (Castagnoli) of a byte sequence, as an unsigned 32-bit integer.
 * Secret Manager returns this checksum with every payload so that a client
 * can detect corruption in transit.
 */
export function crc32c(bytes: Uint8Array): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function requestToken(
  fetch: SecretFetch,
  request: Parameters<typeof secretHttp>[1],
  now: () => Date,
): Promise<IssuedToken> {
  const response = await secretHttp(fetch, request, TOKEN_NAME, TOKEN_SERVICE);
  if (response.status !== 200) {
    const retry = response.status === 429 || response.status >= 500;
    throw httpFailure(
      TOKEN_NAME,
      TOKEN_SERVICE,
      response.status,
      retry ? "unavailable" : "access-denied",
    );
  }
  const issued = readTokenAnswer(response.json, now());
  if (issued === null) throw badAnswer(TOKEN_NAME, TOKEN_SERVICE, "returned no access token");
  return issued;
}

/** Settings for the metadata-server token source. */
export interface GoogleMetadataTokenOptions extends TokenCacheOptions {
  readonly fetch: SecretFetch;
  /** Overrides the metadata host. Default `metadata.google.internal`. */
  readonly host?: string;
}

/**
 * Tokens from the metadata server of the Google Cloud compute platform the
 * process runs on, with no stored credential:
 * `GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token`
 * with the header `Metadata-Flavor: Google`.
 * See https://cloud.google.com/compute/docs/access/authenticate-workloads
 */
export function googleMetadataToken(options: GoogleMetadataTokenOptions): TokenSource {
  const host = options.host ?? "metadata.google.internal";
  return cachedTokenSource(
    (signal) =>
      requestToken(
        options.fetch,
        {
          method: "GET",
          url: `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`,
          headers: { "Metadata-Flavor": "Google" },
          ...(signal === undefined ? {} : { signal }),
        },
        options.now,
      ),
    options,
  );
}

/** Settings for the service-account-key token source. */
export interface GoogleServiceAccountTokenOptions extends TokenCacheOptions {
  readonly fetch: SecretFetch;
  /** The service account's e-mail-style identifier (`client_email` in its key file). */
  readonly clientEmail: string;
  /** The PEM private key (`private_key` in the key file), normally `() => resolver.get(name)`. */
  readonly privateKey: () => Promise<Secret>;
  /** Optional key id, sent as `kid`. */
  readonly keyId?: string;
  readonly scope?: string;
  /** Overrides the token endpoint. Default `https://oauth2.googleapis.com/token`. */
  readonly tokenUri?: string;
}

const base64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

/**
 * Tokens from a service account key: a JWT signed with RS256 by `node:crypto`
 * (header `alg`, `typ`; claims `iss`, `scope`, `aud`, `iat`, `exp` one hour
 * later) is exchanged at the token endpoint with
 * `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`.
 * See https://developers.google.com/identity/protocols/oauth2/service-account
 *
 * Invariant: the private key is revealed only to sign and is never sent.
 * Prefer the metadata server where the platform has one; a key file is a
 * long-lived credential.
 */
export function googleServiceAccountToken(options: GoogleServiceAccountTokenOptions): TokenSource {
  const tokenUri = options.tokenUri ?? "https://oauth2.googleapis.com/token";
  return cachedTokenSource(async (signal) => {
    const issuedAt = Math.floor(options.now().getTime() / 1000);
    const header = {
      alg: "RS256",
      typ: "JWT",
      ...(options.keyId === undefined ? {} : { kid: options.keyId }),
    };
    const claims = {
      iss: options.clientEmail,
      scope: options.scope ?? CLOUD_PLATFORM_SCOPE,
      aud: tokenUri,
      iat: issuedAt,
      exp: issuedAt + 3600,
    };
    const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    let signature: string;
    try {
      signature = createSign("RSA-SHA256")
        .update(unsigned)
        .sign((await options.privateKey()).reveal(), "base64url");
    } catch (error) {
      if (error instanceof SecretError) throw error;
      // The crypto error is dropped: it can describe the key material.
      throw new SecretError("invalid", "the Google service account key could not be used to sign");
    }
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    });
    return requestToken(
      options.fetch,
      {
        method: "POST",
        url: tokenUri,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        ...(signal === undefined ? {} : { signal }),
      },
      options.now,
    );
  }, options);
}

/** What the Secret Manager provider needs. */
export interface GoogleSecretManagerProviderOptions {
  readonly fetch: SecretFetch;
  readonly token: TokenSource;
  /** Overrides the API endpoint (a regional endpoint). Default `https://secretmanager.googleapis.com`. */
  readonly endpoint?: string;
}

const RESOURCE =
  /^projects\/([A-Za-z0-9_.:-]+)\/secrets\/([A-Za-z0-9_-]+)(?:\/versions\/([A-Za-z0-9_-]+))?$/u;

/**
 * `gcp-sm:projects/<project>/secrets/<secret>[/versions/<version>]` — a
 * secret version in Google Secret Manager (the latest when no version is
 * named), read over the REST API with a bearer token. **Experimental:**
 * written from the API documentation and not yet verified against the live
 * service.
 *
 * Request: `GET https://secretmanager.googleapis.com/v1/{name}:access`; the
 * value is `payload.data` (base64), checked against `payload.dataCrc32c`
 * when that is present.
 * See https://cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets.versions/access
 * and https://cloud.google.com/secret-manager/docs/reference/rest/v1/SecretPayload
 *
 * Invariants: a payload whose checksum does not match is refused; a payload
 * that is not UTF-8 text is refused rather than mangled; a 401 leads to one
 * new token and one retry at most; no part of a response body appears in an
 * error.
 */
export function createGoogleSecretManagerProvider(
  options: GoogleSecretManagerProviderOptions,
): SecretProvider {
  const service = "Google Secret Manager";
  const endpoint = (options.endpoint ?? "https://secretmanager.googleapis.com").replace(
    /\/+$/u,
    "",
  );
  return {
    scheme: "gcp-sm",
    experimental: true,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      const match = RESOURCE.exec(locator);
      if (match === null) {
        throw new SecretError(
          "invalid",
          `secret '${name}': a gcp-sm source has the form gcp-sm:projects/<project>/secrets/<secret>[/versions/<version>]`,
          name,
        );
      }
      const resource = `projects/${match[1] ?? ""}/secrets/${match[2] ?? ""}/versions/${match[3] ?? "latest"}`;
      const response = await withTokenRetry(
        options.token,
        (token) =>
          secretHttp(
            options.fetch,
            {
              method: "GET",
              url: `${endpoint}/v1/${resource}:access`,
              headers: { authorization: `Bearer ${token.reveal()}` },
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            },
            name,
            service,
          ),
        undefined,
        request.signal,
      );
      if (response.status !== 200) throw httpFailure(name, service, response.status);
      const payload = asRecord(asRecord(response.json)?.["payload"]);
      const data = payload?.["data"];
      if (typeof data !== "string") throw badAnswer(name, service, "returned no payload");
      const expected = payload?.["dataCrc32c"];
      if (typeof expected === "string" || typeof expected === "number") {
        if (String(crc32c(Buffer.from(data, "base64"))) !== String(expected)) {
          throw badAnswer(name, service, "returned a payload that fails its checksum");
        }
      }
      const value = base64ToText(data);
      if (value === null) throw badAnswer(name, service, "returned a payload that is not text");
      return { secret: new Secret(value) };
    },
  };
}
