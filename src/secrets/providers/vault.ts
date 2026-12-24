import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretProvider, SecretRequest } from "../types.js";
import { asRecord, badAnswer, httpFailure, secretHttp, withTokenRetry } from "./http.js";
import type { SecretFetch, TokenSource } from "./http.js";

const SERVICE = "the Vault server";

/** What the Vault provider needs. */
export interface VaultProviderOptions {
  readonly fetch: SecretFetch;
  /** The server address, for example `https://vault.example.net:8200`. Must be `https:` unless `allowInsecure` is set. */
  readonly address: string;
  /** The Vault token; normally {@link secretTokenSource} over a declared secret. */
  readonly token: TokenSource;
  /** Sent as `X-Vault-Namespace` when set. */
  readonly namespace?: string;
  /** Permits an `http:` address (a local development server). Off by default. */
  readonly allowInsecure?: boolean;
}

/** A parsed `vault:` locator. */
export interface VaultLocator {
  readonly mount: string;
  readonly path: string;
  readonly field: string;
  readonly version?: number;
}

/**
 * Parses `<mount>/<path>[?version=N]#<field>`. The mount is the first path
 * segment. Returns null when a part is missing or malformed.
 */
export function parseVaultLocator(locator: string): VaultLocator | null {
  const hash = locator.lastIndexOf("#");
  if (hash <= 0) return null;
  const field = locator.slice(hash + 1);
  let rest = locator.slice(0, hash);
  let version: number | undefined;
  const query = rest.indexOf("?");
  if (query >= 0) {
    const match = /^version=([1-9][0-9]*)$/u.exec(rest.slice(query + 1));
    if (match === null) return null;
    version = Number(match[1]);
    rest = rest.slice(0, query);
  }
  const segments = rest.split("/");
  if (segments.length < 2 || segments.some((segment) => segment === "" || segment === "..")) {
    return null;
  }
  const [mount = "", ...path] = segments;
  if (field === "") return null;
  return version === undefined
    ? { mount, path: path.join("/"), field }
    : { mount, path: path.join("/"), field, version };
}

/**
 * `vault:<mount>/<path>#<field>` — one field of a secret in a HashiCorp Vault
 * KV version 2 engine, read over the HTTP API. **Experimental:** written from
 * the API documentation and not yet verified against a live server.
 *
 * Request: `GET {address}/v1/{mount}/data/{path}[?version=N]` with
 * `X-Vault-Token` (and `X-Vault-Namespace`); the value is `data.data[field]`.
 * See https://developer.hashicorp.com/vault/api-docs/secret/kv/kv-v2 and
 * https://developer.hashicorp.com/vault/api-docs (headers, status codes).
 *
 * Invariants: the token travels only in a header, only to the configured
 * address, only over TLS unless explicitly allowed, and never across a
 * redirect; a 403 leads to one new token and one retry at most; no part of
 * a response body appears in an error.
 */
export function createVaultProvider(options: VaultProviderOptions): SecretProvider {
  const base = options.address.replace(/\/+$/u, "");
  const secure =
    /^https:\/\//iu.test(base) || (options.allowInsecure === true && /^http:\/\//iu.test(base));
  return {
    scheme: "vault",
    experimental: true,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      if (!secure) {
        throw new SecretError(
          "invalid",
          `secret '${name}': the Vault address must use https`,
          name,
        );
      }
      const parsed = parseVaultLocator(locator);
      if (parsed === null) {
        throw new SecretError(
          "invalid",
          `secret '${name}': a vault source has the form vault:<mount>/<path>#<field>`,
          name,
        );
      }
      const path = parsed.path.split("/").map(encodeURIComponent).join("/");
      const query = parsed.version === undefined ? "" : `?version=${String(parsed.version)}`;
      const url = `${base}/v1/${encodeURIComponent(parsed.mount)}/data/${path}${query}`;
      const response = await withTokenRetry(
        options.token,
        (token) =>
          secretHttp(
            options.fetch,
            {
              method: "GET",
              url,
              headers: {
                "X-Vault-Token": token.reveal(),
                ...(options.namespace === undefined
                  ? {}
                  : { "X-Vault-Namespace": options.namespace }),
              },
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            },
            name,
            SERVICE,
          ),
        (answer) => answer.status === 403,
        request.signal,
      );
      if (response.status !== 200) {
        // 472 and 473 are standby and recovery nodes: another node will answer.
        const standby = response.status === 472 || response.status === 473;
        throw standby
          ? httpFailure(name, SERVICE, response.status, "unavailable")
          : httpFailure(name, SERVICE, response.status);
      }
      const fields = asRecord(asRecord(asRecord(response.json)?.["data"])?.["data"]);
      if (fields === undefined) {
        // A deleted or destroyed version answers without data.
        throw new SecretError("not-found", `secret '${name}': ${SERVICE} has no data for it`, name);
      }
      if (!Object.hasOwn(fields, parsed.field)) {
        throw new SecretError(
          "not-found",
          `secret '${name}': the Vault secret has no such field`,
          name,
        );
      }
      const value = fields[parsed.field];
      if (typeof value !== "string") {
        throw badAnswer(name, SERVICE, "returned a field that is not a string");
      }
      return { secret: new Secret(value) };
    },
  };
}
