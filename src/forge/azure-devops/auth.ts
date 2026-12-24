import { z } from "zod";

import { HostError } from "../types.js";
import type { AccessToken, ForgeIdentity, HttpTransport, RepoRef } from "../types.js";
import type { TokenProvider } from "../types.js";

type TokenRequest = { repo?: RepoRef; identity?: ForgeIdentity };

function noOperator(): HostError {
  return new HostError("unsupported", "no operator credential is configured for this forge");
}

/**
 * Personal access tokens. A token is presented as HTTP basic credentials with
 * an empty user name. The values are held only in memory, are never logged,
 * and never appear in an error message.
 */
export class PatTokenProvider implements TokenProvider {
  private readonly bot: string;
  private readonly operator: string | undefined;

  constructor(tokens: { bot: string; operator?: string }) {
    if (tokens.bot === "") throw new TypeError("the Azure DevOps access token is empty");
    this.bot = tokens.bot;
    this.operator = tokens.operator === "" ? undefined : tokens.operator;
  }

  token(request: TokenRequest): Promise<AccessToken> {
    if (request.identity === "operator") {
      if (this.operator === undefined) return Promise.reject(noOperator());
      return Promise.resolve({ value: this.operator, scheme: "basic", username: "" });
    }
    return Promise.resolve({ value: this.bot, scheme: "basic", username: "" });
  }

  /** A static token cannot be refreshed; a rejected one stays rejected until configuration changes. */
  invalidate(): void {}
}

/** Configuration of a Microsoft Entra service principal that signs in with a client secret. */
export interface EntraServicePrincipalConfig {
  readonly tenantId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Sign-in authority. Defaults to the public cloud. */
  readonly authorityHost?: string;
  /** Scope requested. Defaults to the Azure DevOps resource's `.default` scope. */
  readonly scope?: string;
}

/** Default sign-in authority (public cloud). */
export const DEFAULT_ENTRA_AUTHORITY = "https://login.microsoftonline.com";

/** Default scope: every permission granted to the principal on the Azure DevOps resource. */
export const DEFAULT_ADO_SCOPE = "https://app.vssps.visualstudio.com/.default";

/** A token is replaced this long before it expires, so a request never starts with a token about to lapse. */
export const TOKEN_EXPIRY_MARGIN_MS = 5 * 60_000;

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().positive(),
});

/**
 * A Microsoft Entra service principal using the OAuth 2.0 client-credentials
 * grant. The token request goes through the injected transport (no vendor
 * SDK), the token is cached until shortly before it expires, concurrent
 * callers share one request, and neither the secret nor the token ever
 * appears in an error message.
 */
export class EntraServicePrincipalTokenProvider implements TokenProvider {
  private cached: AccessToken | null = null;
  private pending: Promise<AccessToken> | null = null;
  private readonly url: string;
  private readonly form: string;

  /**
   * @param transport sends the token request. It must not attach forge
   * credentials: the request authenticates with the client secret in its body.
   */
  constructor(
    config: EntraServicePrincipalConfig,
    private readonly transport: HttpTransport,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!/^[A-Za-z0-9.-]+$/u.test(config.tenantId)) {
      throw new TypeError("the Entra tenant must be a tenant id or a domain name");
    }
    if (config.clientId === "" || config.clientSecret === "") {
      throw new TypeError("the Entra client id and client secret must not be empty");
    }
    const authority = (config.authorityHost ?? DEFAULT_ENTRA_AUTHORITY).replace(/\/+$/u, "");
    this.url = `${authority}/${config.tenantId}/oauth2/v2.0/token`;
    this.form = new URLSearchParams({
      client_id: config.clientId,
      scope: config.scope ?? DEFAULT_ADO_SCOPE,
      client_secret: config.clientSecret,
      grant_type: "client_credentials",
    }).toString();
  }

  token(request: TokenRequest): Promise<AccessToken> {
    if (request.identity === "operator") return Promise.reject(noOperator());
    const cached = this.cached;
    if (
      cached?.expiresAt !== undefined &&
      cached.expiresAt.getTime() - TOKEN_EXPIRY_MARGIN_MS > this.now().getTime()
    ) {
      return Promise.resolve(cached);
    }
    this.pending ??= this.acquire().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  invalidate(): void {
    this.cached = null;
  }

  private async acquire(): Promise<AccessToken> {
    const requestedAt = this.now();
    const response = await this.transport.request({
      method: "POST",
      url: this.url,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: this.form,
    });
    const parsed = tokenResponseSchema.safeParse(response.json);
    if (!parsed.success) {
      // Never echo the body: on some failures it repeats request parameters.
      throw new HostError("forbidden", "the Entra token endpoint answered without an access token");
    }
    const token: AccessToken = {
      value: parsed.data.access_token,
      scheme: "bearer",
      expiresAt: new Date(requestedAt.getTime() + parsed.data.expires_in * 1000),
    };
    this.cached = token;
    return token;
  }
}
