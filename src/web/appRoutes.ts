/** The addresses that chat apps use: the sign-in of `appSignin.ts`, and the question to `mcp.ts`. No platform objects. */
import type { StatusSnapshot } from "../core/statusSnapshot.js";
import { html } from "../util/html.js";
import {
  RESOURCE_PATH,
  answerUrl,
  challengeHeader,
  consentToken,
  exchange,
  issueCode,
  listable,
  metadataOf,
  readAccess,
  readAuthorize,
  readConsent,
  registerApp,
} from "./appSignin.js";
import type { UseOnce } from "./appSignin.js";
import { handleMcp } from "./mcp.js";
import { row, whole } from "./pageParts.js";
import { statusText } from "./statusText.js";

const SERVER_PATH = "/.well-known/oauth-authorization-server";
const DOCUMENTS = [RESOURCE_PATH, `${RESOURCE_PATH}/mcp`, SERVER_PATH, `${SERVER_PATH}/mcp`];

/** Each address with the methods it takes. */
export const APP_ROUTES: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ...DOCUMENTS.map((path) => [path, ["GET", "HEAD"]] as const),
  ["/register", ["POST"]],
  ["/authorize", ["GET", "HEAD", "POST"]],
  ["/token", ["POST"]],
  ["/mcp", ["POST"]],
]);

/** The largest body that any of them takes. */
export const APP_MAX_BYTES = 64 * 1024;

export interface AppCall {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array | undefined;
  readonly now: Date;
  /** Who is signed in at this site in this browser, and the cookie that says so. */
  readonly session: { readonly account: string; readonly cookie: string } | null;
}

export interface AppPorts {
  readonly origin: string;
  readonly secret: string;
  /** The exact addresses that an answer may go to. */
  readonly allowed: ReadonlySet<string>;
  readonly useOnce: UseOnce;
  /** What this account may read. `none`: there is no report. */
  readonly view: (
    account: string,
    now: Date,
  ) => Promise<{ readonly snapshot: StatusSnapshot; readonly arrivedAt?: Date } | "none" | null>;
  readonly log: (event: string, fields?: Readonly<Record<string, string | number>>) => void;
}

export interface AppReply {
  readonly status: number;
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** The browser signs in first and comes back to this address. */
  readonly signIn?: string;
  /** Where the form of the page may lead to, besides this site. */
  readonly formTo?: string;
}

const json = (
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): AppReply => ({
  status,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...headers },
});

function parsed(body: Uint8Array | undefined): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown;
  } catch {
    return undefined;
  }
}

function pageOf(title: string, status: number, content: Parameters<typeof whole>[2]): AppReply {
  return {
    status,
    body: whole(html`<h1>${title}</h1>`, html``, html`<main>${content}</main>`, {
      ...{ title, footer: undefined },
    }),
    headers: { "content-type": "text/html; charset=utf-8" },
  };
}

/** Known by the address that the answer goes to, never by the name an app gives itself. */
function appName(returnTo: string): string {
  const { hostname } = new URL(returnTo);
  if (hostname.startsWith("claude.")) return "Claude";
  if (hostname === "chatgpt.com") return "ChatGPT";
  return hostname === "oauth-redirect.googleusercontent.com" ? "Gemini" : hostname;
}

async function authorize(ports: AppPorts, call: AppCall): Promise<AppReply> {
  const { secret, origin, log } = ports;
  const { session, now } = call;
  const again = (status: number): AppReply =>
    pageOf(
      "The app could not be connected",
      status,
      html`<p>Start again in the app. Hail connects only the apps that its operator allows.</p>`,
    );
  if (call.method === "POST") {
    if (call.headers["origin"] !== origin || session === null) return again(403);
    const form = new URLSearchParams(new TextDecoder().decode(call.body));
    const who = { account: session.account, browser: session.cookie };
    const request = readConsent(secret, form.get("consent"), who, now);
    if (request === null) return again(400);
    const agreed = form.get("decision") === "allow";
    log(agreed ? "site.app.allowed" : "site.app.denied");
    const answer = agreed
      ? { code: issueCode(secret, request, session.account, now) }
      : { error: "access_denied" };
    return { status: 303, headers: { location: answerUrl(request, origin, answer) } };
  }
  const query = call.headers["query"] ?? "";
  const read = readAuthorize(secret, new URLSearchParams(query), ports);
  if (read.kind === "refused") return again(400);
  if (read.kind === "redirect") return { status: 302, headers: { location: read.to } };
  if (session === null) return { status: 302, signIn: `/authorize?${query}` };
  const { account, cookie } = session;
  if ((await ports.view(account, now)) === null)
    return pageOf(
      "This account has no view",
      403,
      html`<p>Hail tells this account nothing. Account: ${account}</p>`,
    );
  const { request } = read;
  const app = appName(request.returnTo);
  const consent = consentToken(secret, request, { account, browser: cookie }, now);
  const page = pageOf(
    `Let ${app} read the status of Hail?`,
    200,
    html`<p>
        It can read what you see on this site: how Hail is doing, and where its issues and pull
        requests stand. It can change nothing.
      </p>
      <p>Go on only if you started this in ${app} just now.</p>
      <dl>${row("Your account", account)}${row("Goes to", request.returnTo)}</dl>
      <form method="post" action="/authorize">
        <input type="hidden" name="consent" value="${consent}" />
        <button name="decision" value="allow">Allow</button>
        <button name="decision" value="deny">Do not allow</button>
      </form>`,
  );
  return { ...page, formTo: new URL(request.returnTo).origin };
}

async function answer(ports: AppPorts, call: AppCall): Promise<AppReply> {
  const { headers, now } = call;
  const account = readAccess(ports.secret, headers["authorization"], now);
  if (account === null)
    return { status: 401, headers: { "www-authenticate": challengeHeader(ports.origin) } };
  const message = parsed(call.body);
  if (message === undefined) {
    const error = { code: -32700, message: "Not JSON" };
    return json(400, { jsonrpc: "2.0", id: null, error });
  }
  const view = await ports.view(account, now);
  const { status, body } = handleMcp(message, {
    header: (name) => headers[name] ?? null,
    status: (about) => {
      ports.log("site.app.answered");
      if (view === null) return null;
      if (view === "none") return "No report of Hail has arrived. How things stand is not known.";
      const { snapshot, arrivedAt } = view;
      return statusText(snapshot, {
        now,
        about,
        ...(arrivedAt === undefined ? {} : { arrivedAt }),
      });
    },
  });
  return body === undefined ? { status } : json(status, body);
}

/** The address that an operator may want to list, so that nobody has to guess it. */
function refusedAddress(wish: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof wish !== "object" || wish === null || !("redirect_uris" in wish)) return undefined;
  const { redirect_uris: returns } = wish;
  const address = Array.isArray(returns) ? returns.slice(0, 5).find(listable) : undefined;
  return address === undefined ? undefined : { address };
}

/** Answers a call to one of {@link APP_ROUTES}, whose method was checked before. */
export async function appRoute(ports: AppPorts, call: AppCall): Promise<AppReply> {
  const { path, body, headers, now } = call;
  if ((body?.byteLength ?? 0) > APP_MAX_BYTES) return { status: 413 };
  if (path === "/authorize") return authorize(ports, call);
  if (path === "/mcp") return answer(ports, call);
  if (path === "/register") {
    const wish = parsed(body);
    const reply = registerApp(ports.secret, wish, { now, allowed: ports.allowed });
    if (reply.status === 201) ports.log("site.app.registered");
    else ports.log("site.app.refused", refusedAddress(wish));
    return json(reply.status, reply.body);
  }
  if (path === "/token") {
    const { authorization } = headers;
    const form = new URLSearchParams(new TextDecoder().decode(body));
    const given = { form, ...(authorization === undefined ? {} : { authorization }) };
    const reply = await exchange(ports.secret, given, { now, useOnce: ports.useOnce });
    ports.log(reply.status === 200 ? "site.app.connected" : "site.app.refused");
    const basic = reply.status === 401 ? { "www-authenticate": 'Basic realm="Hail"' } : {};
    return json(reply.status, reply.body, basic);
  }
  const { resource, server } = metadataOf(ports.origin);
  return json(200, path.startsWith(RESOURCE_PATH) ? resource : server);
}
