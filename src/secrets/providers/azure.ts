import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { ProvidedSecret, SecretProvider, SecretRequest } from "../types.js";
import {
  asRecord,
  badAnswer,
  cachedTokenSource,
  httpFailure,
  readTokenAnswer,
  secretHttp,
  withTokenRetry,
} from "./http.js";
import type { IssuedToken, SecretFetch, TokenCacheOptions, TokenSource } from "./http.js";

/** The Key Vault REST API version this provider was written against. */
export const AZURE_KEY_VAULT_API_VERSION = "2025-07-01";

/** The resource a Key Vault token is issued for. */
const VAULT_RESOURCE = "https://vault.azure.net";
const TOKEN_SERVICE = "the Azure token service";

async function requestToken(
  fetch: SecretFetch,
  request: Parameters<typeof secretHttp>[1],
  now: () => Date,
): Promise<IssuedToken> {
  const name = "(azure token)";
  const response = await secretHttp(fetch, request, name, TOKEN_SERVICE);
  if (response.status !== 200) {
    // A token endpoint answers 400 for a wrong secret or tenant; 404, 410 and 429 from the
    // instance metadata service mean "retry later" per its documentation.
    const retry = [404, 410, 429].includes(response.status) || response.status >= 500;
    throw httpFailure(
      name,
      TOKEN_SERVICE,
      response.status,
      retry ? "unavailable" : "access-denied",
    );
  }
  const issued = readTokenAnswer(response.json, now());
  if (issued === null) throw badAnswer(name, TOKEN_SERVICE, "returned no access token");
  return issued;
}

/** Settings for the client-credentials flow. */
export interface AzureClientCredentialsOptions extends TokenCacheOptions {
  readonly fetch: SecretFetch;
  /** Directory (tenant) id or domain. */
  readonly tenantId: string;
  /** Application (client) id. */
  readonly clientId: string;
  /** The client secret, normally `() => resolver.get(name)`. */
  readonly clientSecret: () => Promise<Secret>;
  /** Overrides the authority host for sovereign clouds. Default `https://login.microsoftonline.com`. */
  readonly authority?: string;
}

/**
 * Tokens for Key Vault from an app registration's client secret, using the
 * OAuth 2.0 client-credentials grant:
 * `POST {authority}/{tenant}/oauth2/v2.0/token` with form fields `client_id`,
 * `scope=https://vault.azure.net/.default`, `client_secret` and
 * `grant_type=client_credentials`.
 * See https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow
 *
 * Invariant: the client secret is revealed only to build the form body and is
 * sent only to the authority.
 */
export function azureClientCredentialsToken(options: AzureClientCredentialsOptions): TokenSource {
  const authority = (options.authority ?? "https://login.microsoftonline.com").replace(/\/+$/u, "");
  return cachedTokenSource(async (signal) => {
    const form = new URLSearchParams({
      client_id: options.clientId,
      scope: `${VAULT_RESOURCE}/.default`,
      client_secret: (await options.clientSecret()).reveal(),
      grant_type: "client_credentials",
    });
    return requestToken(
      options.fetch,
      {
        method: "POST",
        url: `${authority}/${encodeURIComponent(options.tenantId)}/oauth2/v2.0/token`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        ...(signal === undefined ? {} : { signal }),
      },
      options.now,
    );
  }, options);
}

/** Settings for a managed identity. */
export interface AzureManagedIdentityOptions extends TokenCacheOptions {
  readonly fetch: SecretFetch;
  /** Selects a user-assigned identity. Omit for the system-assigned one. */
  readonly clientId?: string;
  /**
   * The platform's token endpoint and its header value, as the hosting
   * platform provides them (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`). When
   * absent, the instance metadata service of a virtual machine is used.
   */
  readonly identityEndpoint?: string;
  readonly identityHeader?: () => Promise<Secret>;
}

/**
 * Tokens for Key Vault from a managed identity, with no stored credential.
 *
 * - On a virtual machine: `GET http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=…`
 *   with the header `Metadata: true`.
 *   See https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/how-to-use-vm-token
 * - On an app or functions platform: `GET {IDENTITY_ENDPOINT}?resource=…&api-version=2019-08-01`
 *   with the header `X-IDENTITY-HEADER`.
 *   See https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity
 */
export function azureManagedIdentityToken(options: AzureManagedIdentityOptions): TokenSource {
  return cachedTokenSource(async (signal) => {
    const query = new URLSearchParams({ resource: VAULT_RESOURCE });
    if (options.clientId !== undefined) query.set("client_id", options.clientId);
    let url: string;
    let headers: Record<string, string>;
    if (options.identityEndpoint !== undefined && options.identityHeader !== undefined) {
      query.set("api-version", "2019-08-01");
      const join = options.identityEndpoint.includes("?") ? "&" : "?";
      url = `${options.identityEndpoint}${join}${query.toString()}`;
      headers = { "X-IDENTITY-HEADER": (await options.identityHeader()).reveal() };
    } else {
      query.set("api-version", "2018-02-01");
      url = `http://169.254.169.254/metadata/identity/oauth2/token?${query.toString()}`;
      headers = { Metadata: "true" };
    }
    return requestToken(
      options.fetch,
      { method: "GET", url, headers, ...(signal === undefined ? {} : { signal }) },
      options.now,
    );
  }, options);
}

/** What the Key Vault provider needs. */
export interface AzureKeyVaultProviderOptions {
  readonly fetch: SecretFetch;
  readonly token: TokenSource;
  /** The DNS suffix of vault hosts, for sovereign clouds. Default `vault.azure.net`. */
  readonly dnsSuffix?: string;
  readonly apiVersion?: string;
}

const VAULT_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{1,22})[A-Za-z0-9]$/u;
const OBJECT_NAME = /^[A-Za-z0-9-]{1,127}$/u;
const VERSION = /^[A-Za-z0-9]{1,64}$/u;

/**
 * `azure-kv:<vault>/<secret>[/<version>]` — a secret in Azure Key Vault, read
 * over the REST API with a bearer token. **Experimental:** written from the
 * API documentation and not yet verified against the live service.
 *
 * Request: `GET https://{vault}.vault.azure.net/secrets/{name}[/{version}]?api-version=2025-07-01`;
 * the value is `value`, and `attributes.exp` (seconds since the epoch), when
 * present, bounds how long the value is cached.
 * See https://learn.microsoft.com/en-us/rest/api/keyvault/secrets/get-secret/get-secret
 *
 * Invariants: the vault name is validated before it becomes part of a host
 * name, so a source cannot direct the token to another host; a 401 leads to
 * one new token and one retry at most; no part of a response body appears in
 * an error.
 */
export function createAzureKeyVaultProvider(options: AzureKeyVaultProviderOptions): SecretProvider {
  const service = "Azure Key Vault";
  const suffix = options.dnsSuffix ?? "vault.azure.net";
  const apiVersion = options.apiVersion ?? AZURE_KEY_VAULT_API_VERSION;
  return {
    scheme: "azure-kv",
    experimental: true,
    async resolve(request: SecretRequest): Promise<ProvidedSecret> {
      const { name, locator } = request.declaration;
      const [vault = "", secretName = "", version, ...extra] = locator.split("/");
      const valid =
        VAULT_NAME.test(vault) &&
        OBJECT_NAME.test(secretName) &&
        (version === undefined || VERSION.test(version)) &&
        extra.length === 0;
      if (!valid) {
        throw new SecretError(
          "invalid",
          `secret '${name}': an azure-kv source has the form azure-kv:<vault>/<secret>[/<version>]`,
          name,
        );
      }
      const path = version === undefined ? secretName : `${secretName}/${version}`;
      const url = `https://${vault}.${suffix}/secrets/${path}?api-version=${encodeURIComponent(apiVersion)}`;
      const response = await withTokenRetry(
        options.token,
        (token) =>
          secretHttp(
            options.fetch,
            {
              method: "GET",
              url,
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
      const bundle = asRecord(response.json);
      const value = bundle?.["value"];
      if (typeof value !== "string") throw badAnswer(name, service, "returned no secret value");
      const exp = asRecord(bundle?.["attributes"])?.["exp"];
      return typeof exp === "number" && Number.isFinite(exp)
        ? { secret: new Secret(value), expiresAt: new Date(exp * 1000) }
        : { secret: new Secret(value) };
    },
  };
}
