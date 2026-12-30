/**
 * The rules of the sign-in for chat apps: OAuth 2.1 with PKCE and registration
 * by the app itself. Pure.
 *
 * Nothing is kept but "this id was used". All else is signed by the site and
 * carried by the app. Each kind of thing has a purpose of its own in the
 * signature, so that none is ever taken for another. Whoever changes the
 * secret ends every connection.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const MAX_TOKEN = 4096;
const MAX_FORM = 16 * 1024;
const MAX_STATE = 1024;
const MINUTE = 60_000;
const CONSENT_MS = 10 * MINUTE;
const CODE_MS = MINUTE;
/** A week: one of the apps called the connection broken right after it renewed an hourly one. */
const ACCESS_MS = 7 * 24 * 60 * MINUTE;
const REFRESH_MS = 90 * 24 * 60 * MINUTE;
/** How long a used refresh token is good for once more, for an answer that got lost. */
const LOST_ANSWER_MS = 10 * MINUTE;

type Purpose =
  "hail-app-v1" | "hail-consent-v1" | "hail-code-v1" | "hail-access-v1" | "hail-refresh-v1";
const CLIENT_PURPOSE = "hail-app-client-v1";
const METHODS = ["none", "client_secret_post", "client_secret_basic"];

const isText = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is number => Number.isSafeInteger(value);
const isAccount = (value: unknown): value is string => isText(value) && /^\d{1,20}$/u.test(value);
const isHash = (value: unknown): value is string =>
  isText(value) && /^[A-Za-z0-9_-]{43}$/u.test(value);

const hash = (value: string): string => createHash("sha256").update(value).digest("base64url");
const mac = (secret: string, purpose: string, text: string): string =>
  createHmac("sha256", secret).update(`${purpose}\n${text}`).digest("base64url");
const newId = (): string => randomBytes(32).toString("base64url");
function same(left: string, right: string): boolean {
  const [a, b] = [Buffer.from(left), Buffer.from(right)];
  return a.length === b.length && timingSafeEqual(a, b);
}

function sign(secret: string, purpose: Purpose, payload: object): string {
  const text = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${text}.${mac(secret, purpose, text)}`;
}

type Shape = Readonly<Record<string, (value: unknown) => boolean>>;

/** What was signed for this purpose, or null. Nothing of it is parsed before the signature is right. */
function open(
  secret: string,
  purpose: Purpose,
  token: string | null | undefined,
  shape: Shape,
): Record<string, unknown> | null {
  if (token === null || token === undefined || token.length > MAX_TOKEN) return null;
  const [text = "", signature = "", ...rest] = token.split(".");
  if (rest.length > 0 || !same(signature, mac(secret, purpose, text))) return null;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  const right =
    Object.keys(payload).length === Object.keys(shape).length &&
    Object.entries(shape).every(([key, fits]) => fits(payload[key]));
  return right ? payload : null;
}

/**
 * Addresses that belong to one app only. Those of Gemini, and others of ChatGPT, name a project or
 * a connector that anybody can make, so an operator adds the exact ones of their own.
 */
const BUILT_IN = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
];

/** A plain address: no port, person, question or mark, and no other way to write the same. */
function isPlain(address: unknown): address is string {
  if (!isText(address) || address.length > 300 || !URL.canParse(address)) return false;
  const { hostname, pathname } = new URL(address);
  return /^[a-z0-9.-]+$/u.test(hostname) && address === `https://${hostname}${pathname}`;
}

/** Where an answer may go: the built-in addresses and those that the operator lists, or null when one of these is not plain. */
export function returnAddresses(listed = ""): ReadonlySet<string> | null {
  const own = listed.split(/[\s,]+/u).filter((address) => address !== "");
  return own.every(isPlain) ? new Set([...BUILT_IN, ...own]) : null;
}

/** An address of Gemini or ChatGPT that the operator may want to list. Safe to log: it holds no secret. */
export const listable = (address: unknown): address is string =>
  isPlain(address) &&
  /^https:\/\/(?:oauth-redirect\.googleusercontent\.com\/[ra]|chatgpt\.com\/connector\/oauth)\/[A-Za-z0-9_.-]{1,128}$/u.test(
    address,
  );

export interface OAuthReply {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}
const fail = (error: string, status = 400): OAuthReply => ({ status, body: { error } });

const isReturns = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= 5 && value.every(isPlain);

const APP: Shape = {
  returns: isReturns,
  method: (value) => isText(value) && METHODS.includes(value),
  at: isTime,
};
function appOf(secret: string, clientId: string | null) {
  const app = open(secret, "hail-app-v1", clientId, APP);
  return app === null || clientId === null
    ? null
    : { clientId, returns: app["returns"] as string[], method: app["method"] as string };
}

/** Registers an app (RFC 7591). The name it gives itself is not kept: nobody could check it. */
export function registerApp(
  secret: string,
  body: unknown,
  { now, allowed }: { readonly now: Date; readonly allowed: ReadonlySet<string> },
): OAuthReply {
  if (typeof body !== "object" || body === null) return fail("invalid_client_metadata");
  // Everything else that an app says about itself is ignored, as the standard asks.
  const { redirect_uris: returns, token_endpoint_auth_method: method = "client_secret_basic" } =
    body as Record<string, unknown>;
  if (!isReturns(returns) || !returns.every((address) => allowed.has(address)))
    return fail("invalid_redirect_uri");
  if (!isText(method) || !METHODS.includes(method)) return fail("invalid_client_metadata");
  const clientId = sign(secret, "hail-app-v1", { returns, method, at: now.getTime() });
  return {
    status: 201,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      ...(method === "none"
        ? {}
        : { client_secret: mac(secret, CLIENT_PURPOSE, clientId), client_secret_expires_at: 0 }),
      redirect_uris: returns,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  };
}

/** What an app asks a person for. */
export interface AppRequest {
  readonly clientId: string;
  readonly returnTo: string;
  readonly challenge: string;
  readonly state: string;
}
export type AuthorizeReading =
  /** Nothing goes back to an address that is not known to be the app's. */
  | { readonly kind: "refused" }
  | { readonly kind: "redirect"; readonly to: string }
  | { readonly kind: "request"; readonly request: AppRequest };

/** Reads what the app put into the address of the consent page. */
export function readAuthorize(
  secret: string,
  query: URLSearchParams,
  { origin, allowed }: { readonly origin: string; readonly allowed: ReadonlySet<string> },
): AuthorizeReading {
  const keys = [...query.keys()];
  if (new Set(keys).size !== keys.length) return { kind: "refused" };
  const app = appOf(secret, query.get("client_id"));
  const returnTo = query.get("redirect_uri") ?? "";
  const state = query.get("state") ?? "";
  // Asked again: the operator may have taken the address off the list since.
  if (app?.returns.includes(returnTo) !== true || !allowed.has(returnTo))
    return { kind: "refused" };
  if (state.length > MAX_STATE || !/^[\x20-\x7e]*$/u.test(state)) return { kind: "refused" };
  const back = (error: string) =>
    ({ kind: "redirect", to: answerUrl({ returnTo, state }, origin, { error }) }) as const;
  if (query.get("response_type") !== "code") return back("unsupported_response_type");
  const challenge = query.get("code_challenge");
  if (query.get("code_challenge_method") !== "S256" || !isHash(challenge))
    return back("invalid_request");
  if ((query.get("resource") ?? `${origin}/mcp`) !== `${origin}/mcp`) return back("invalid_target");
  return { kind: "request", request: { clientId: app.clientId, returnTo, challenge, state } };
}

/** The address that takes the browser back to the app. */
export function answerUrl(
  { returnTo, state }: Pick<AppRequest, "returnTo" | "state">,
  origin: string,
  answer: { readonly code: string } | { readonly error: string },
): string {
  const url = new URL(returnTo);
  for (const [key, value] of Object.entries(answer)) url.searchParams.set(key, String(value));
  if (state !== "") url.searchParams.set("state", state);
  url.searchParams.set("iss", origin);
  return url.href;
}

const REQUEST: Shape = { returnTo: isPlain, challenge: isHash, state: isText };
const CONSENT: Shape = {
  ...REQUEST,
  ...{ clientId: isText, account: isAccount, browser: isHash, until: isTime },
};

/** What the consent page carries: the question as the person saw it, for this account in this browser only. */
export function consentToken(
  secret: string,
  request: AppRequest,
  { account, browser }: { readonly account: string; readonly browser: string },
  now: Date,
): string {
  const until = now.getTime() + CONSENT_MS;
  return sign(secret, "hail-consent-v1", { ...request, account, browser: hash(browser), until });
}

export function readConsent(
  secret: string,
  token: string | null,
  { account, browser }: { readonly account: string; readonly browser: string },
  now: Date,
): AppRequest | null {
  const consent = open(secret, "hail-consent-v1", token, CONSENT);
  if (consent === null || Number(consent["until"]) <= now.getTime()) return null;
  if (consent["account"] !== account || consent["browser"] !== hash(browser)) return null;
  const { clientId, returnTo, challenge, state } = consent as unknown as AppRequest;
  return { clientId, returnTo, challenge, state };
}

const GRANT: Shape = { client: isHash, account: isAccount, until: isTime };
const CODE: Shape = { ...GRANT, returnTo: isPlain, challenge: isHash, id: isHash };
const REFRESH: Shape = { ...GRANT, id: isHash };

/** The code that the app exchanges for its tokens. Good for a minute and once. */
export function issueCode(
  secret: string,
  { clientId, returnTo, challenge }: AppRequest,
  account: string,
  now: Date,
): string {
  return sign(secret, "hail-code-v1", {
    ...{ client: hash(clientId), account, until: now.getTime() + CODE_MS },
    ...{ returnTo, challenge, id: newId() },
  });
}

/** The app and its secret, from the form or the header. Apps do not always keep to the way they registered. */
function credentials(
  form: URLSearchParams,
  authorization: string | undefined,
): { readonly id: string | null; readonly secret: string | null } | null {
  if (authorization === undefined)
    return { id: form.get("client_id"), secret: form.get("client_secret") };
  const encoded = /^Basic ([A-Za-z0-9+/]+={0,2})$/iu.exec(authorization)?.[1];
  if (encoded === undefined) return null;
  const [id = "", secret = "", ...rest] = Buffer.from(encoded, "base64")
    .toString("utf8")
    .split(":");
  try {
    const plain = (text: string): string => decodeURIComponent(text.replaceAll("+", " "));
    return rest.length > 0 ? null : { id: plain(id), secret: plain(secret) };
  } catch {
    return null;
  }
}

/** Notes that an id was used, and says since when. Kept until `untilMs`. */
export type UseOnce = (
  id: string,
  untilMs: number,
) => Promise<{ readonly first: boolean; readonly usedAt: number }>;

/** Gives an app its tokens, for a code or for the refresh token of the time before. */
export async function exchange(
  secret: string,
  { form, authorization }: { readonly form: URLSearchParams; readonly authorization?: string },
  { now, useOnce }: { readonly now: Date; readonly useOnce: UseOnce },
): Promise<OAuthReply> {
  const keys = [...form.keys()];
  if (new Set(keys).size !== keys.length || form.toString().length > MAX_FORM)
    return fail("invalid_request");
  const given = credentials(form, authorization);
  const app = appOf(secret, given?.id ?? null);
  if (given === null || app === null) return fail("invalid_client", 401);
  if (app.method !== "none") {
    const own = mac(secret, CLIENT_PURPOSE, app.clientId);
    if (!same(given.secret ?? "", own)) return fail("invalid_client", 401);
  }
  const type = form.get("grant_type");
  if (type !== "authorization_code" && type !== "refresh_token")
    return fail("unsupported_grant_type");
  const byCode = type === "authorization_code";
  const grant = byCode
    ? open(secret, "hail-code-v1", form.get("code"), CODE)
    : open(secret, "hail-refresh-v1", form.get("refresh_token"), REFRESH);
  if (grant === null || Number(grant["until"]) <= now.getTime()) return fail("invalid_grant");
  const client = hash(app.clientId);
  if (grant["client"] !== client) return fail("invalid_grant");
  if (byCode) {
    const verifier = form.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(verifier) || hash(verifier) !== grant["challenge"])
      return fail("invalid_grant");
    if (form.get("redirect_uri") !== grant["returnTo"]) return fail("invalid_grant");
  }
  const { first, usedAt } = await useOnce(String(grant["id"]), Number(grant["until"]));
  if (!first && (byCode || now.getTime() - usedAt > LOST_ANSWER_MS)) return fail("invalid_grant");
  const base = { client, account: grant["account"] };
  return {
    status: 200,
    body: {
      access_token: sign(secret, "hail-access-v1", { ...base, until: now.getTime() + ACCESS_MS }),
      token_type: "Bearer",
      expires_in: ACCESS_MS / 1000,
      refresh_token: sign(secret, "hail-refresh-v1", {
        ...{ ...base, until: now.getTime() + REFRESH_MS },
        // Asked twice because the answer was lost, it is the same token: one chain, not two.
        id: byCode ? newId() : hash(`next:${String(grant["id"])}`),
      }),
    },
  };
}

/** Whose question it is, or null. What this account may read is asked anew each time. */
export function readAccess(
  secret: string,
  authorization: string | undefined,
  now: Date,
): string | null {
  const token = /^Bearer ([A-Za-z0-9._-]+)$/iu.exec(authorization ?? "")?.[1];
  const access = open(secret, "hail-access-v1", token, GRANT);
  return access !== null && Number(access["until"]) > now.getTime()
    ? String(access["account"])
    : null;
}

/** The two documents by which an app finds the sign-in (RFC 9728 and RFC 8414). */
export function metadataOf(origin: string) {
  return {
    resource: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Hail",
    },
    server: {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: METHODS,
      authorization_response_iss_parameter_supported: true,
    },
  };
}

export const RESOURCE_PATH = "/.well-known/oauth-protected-resource";
/** Tells an app without a token where the sign-in is. */
export const challengeHeader = (origin: string): string =>
  `Bearer resource_metadata="${origin}${RESOURCE_PATH}/mcp"`;
