import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { html } from "../util/html.js";
import { returnAddresses } from "./appSignin.js";
import { APP_ROUTES, appRoute } from "./appRoutes.js";
import type { UseOnce } from "./appSignin.js";
import { receive } from "./receive.js";
import { STATUS_PAGE_CSP } from "./statusPageStyle.js";
import { statusPage } from "./statusPage.js";
import { itemPage } from "./itemPage.js";
import { healthPage } from "./healthPage.js";
import { copyPage } from "./copyPage.js";
import { statusText } from "./statusText.js";
import { MAX_BYTES, parseEnvelope } from "./wire.js";
import type { Envelope, SiteFacts } from "./wire.js";
import type { SnapshotEntry, StatusSnapshot } from "../core/statusSnapshot.js";
import type { WaitingChange } from "./changeAnswer.js";
import { encodeAnswer } from "./changeAnswer.js";
import { SETTING_ROUTES, mayChange, settingRoute } from "./settingRoutes.js";
import type { KeepResult, KeptChange } from "./settingRoutes.js";
import type { KeptRow } from "./changeHistory.js";
import { tooOld } from "./pageParts.js";

const SIGNIN_COOKIE = "__Host-hail-signin";
const SESSION_COOKIE = "__Host-hail";
/** Every other page may be read with GET and HEAD. */
const METHODS: Readonly<Record<string, readonly string[]>> = {
  "/snapshot": ["PUT"],
  "/sign-out": ["POST"],
  // The way back from a sign-in works once, so nothing may use it up by only looking.
  "/callback": ["GET"],
};
const SESSION_MS = 12 * 60 * 60_000;
const SIGNIN_MS = 10 * 60_000;
const RETAIN_MS = 24 * 60 * 60_000;
const HTML = { "content-type": "text/html; charset=utf-8" };
const LOGIN_FAILED = "Sign-in could not be completed. Please try again.";

export interface Stored {
  readonly raw: string;
  readonly readAt: Date;
  readonly arrivedAt: Date;
}

interface Shown {
  readonly envelope: Envelope;
  readonly arrivedAt?: Date;
}

export interface SiteSettings {
  readonly origin?: string;
  readonly pushSecrets?: readonly string[];
  readonly sessionSecret?: string;
  readonly githubClientId?: string;
  readonly githubClientSecret?: string;
  /** Chat apps may be connected. They are other people's computers, so a site at `localhost` never takes any. */
  readonly apps?: boolean;
  /** Exact addresses of apps that are not built in, divided by commas or spaces. */
  readonly appAddresses?: string;
  /** The site runs on the computer of Hail, so `http://localhost:<port>` is an origin too. */
  readonly local?: boolean;
}

export interface SiteRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body?: Uint8Array;
}

export interface SiteResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | readonly string[]>>;
  readonly body: string | Uint8Array;
}

export interface SitePorts {
  readonly settings: SiteSettings;
  readonly now: () => Date;
  /** Where reports are kept that arrive from elsewhere. Absent: the site takes none, and `read` answers. */
  readonly transact?: <T>(
    decide: (stored: Stored | null) => { readonly next?: Stored; readonly result: T },
  ) => Promise<T>;
  /** The status as it is now, for a site next to the database. */
  readonly read?: () => Promise<Envelope>;
  readonly changes?: {
    /** The private key that signs what people ask for. */
    readonly key: string;
    readonly keep: (change: KeptChange) => Promise<KeepResult>;
    readonly history: (now: Date) => Promise<readonly KeptRow[]>;
    readonly waiting?: (now: Date) => Promise<readonly WaitingChange[]>;
    /** What Hail says became of them. One it has received is not handed out again. */
    readonly heard?: (results: SiteFacts["results"]) => Promise<void>;
  };
  readonly useOnce: UseOnce;
  readonly viewFor: (envelope: Envelope, accountId: string) => Promise<StatusSnapshot | null>;
  readonly fetch: (
    url: string,
    init: {
      readonly method: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
    },
  ) => Promise<{ readonly ok: boolean; readonly json: () => Promise<unknown> }>;
  readonly log: (event: string, fields?: Readonly<Record<string, string | number>>) => void;
}

function constantEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function mac(secret: string, purpose: string, fields: string): string {
  return createHmac("sha256", secret).update(`${purpose}\n${fields}`).digest("hex");
}

function cookieValue(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | null {
  const cookie = headers["cookie"];
  if (cookie === undefined) return null;
  for (const part of cookie.split(";")) {
    const at = part.indexOf("=");
    if (at >= 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

function response(
  status: number,
  body = "",
  extra: Readonly<Record<string, string | readonly string[]>> = {},
): SiteResponse {
  return {
    status,
    body,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // Not "no-referrer": with that a browser sends the sign-out form with the origin "null".
      "referrer-policy": "same-origin",
      "x-robots-tag": "noindex",
      "content-security-policy": STATUS_PAGE_CSP,
      "strict-transport-security": "max-age=31536000",
      ...extra,
    },
  };
}

function page(content: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Hail status</title></head><body><main>${content}</main></body></html>`;
}

function cookie(name: string, value: string, age: number): string {
  return `${name}=${value}; Max-Age=${String(age)}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function clearCookie(name: string): string {
  return cookie(name, "", 0);
}

/** `http` only for this computer itself: there nobody is in between. */
function validOrigin({ origin, local }: SiteSettings): URL | null {
  if (origin === undefined) return null;
  try {
    const url = new URL(origin);
    const here = local === true && url.protocol === "http:" && url.hostname === "localhost";
    return (url.protocol === "https:" || here) && url.origin === origin ? url : null;
  } catch {
    return null;
  }
}

function missing(settings: SiteSettings, route: string): string[] {
  const names: string[] = [];
  if (route === "/snapshot") {
    if (!(settings.pushSecrets?.some((item) => item.length >= 32) ?? false))
      names.push("HAIL_WEBSITE_PUSH_SECRET");
  } else {
    if (validOrigin(settings) === null) names.push("HAIL_WEBSITE_ORIGIN");
    // Whoever sends reports must not be able to sign a session as well.
    const { sessionSecret = "", pushSecrets = [] } = settings;
    if (sessionSecret.length < 32 || pushSecrets.includes(sessionSecret))
      names.push("HAIL_WEBSITE_SESSION_SECRET");
    if ((settings.githubClientId ?? "") === "") names.push("HAIL_WEBSITE_GITHUB_CLIENT_ID");
    if ((settings.githubClientSecret ?? "") === "") names.push("HAIL_WEBSITE_GITHUB_CLIENT_SECRET");
  }
  return names;
}

function parseSession(token: string | null, secret: string, now: Date): string | null {
  if (token === null) return null;
  const fields = token.split(".");
  if (fields.length !== 4) return null;
  const [account, issuedRaw, expiresRaw, signature] = fields;
  if (
    account === undefined ||
    issuedRaw === undefined ||
    expiresRaw === undefined ||
    signature === undefined ||
    !/^\d{1,20}$/u.test(account)
  )
    return null;
  const issued = Number(issuedRaw);
  const expires = Number(expiresRaw);
  if (
    !Number.isSafeInteger(issued) ||
    !Number.isSafeInteger(expires) ||
    expires - issued !== SESSION_MS ||
    issued > now.getTime() ||
    expires <= now.getTime()
  )
    return null;
  return constantEqual(
    signature,
    mac(secret, "hail-session-v1", `${account}.${issuedRaw}.${expiresRaw}`),
  )
    ? account
    : null;
}

function issueSession(account: string, secret: string, now: Date): string {
  const issued = String(now.getTime());
  const expires = String(now.getTime() + SESSION_MS);
  const fields = `${account}.${issued}.${expires}`;
  return `${fields}.${mac(secret, "hail-session-v1", fields)}`;
}

/** The policy of a page with a form, which may lead to these places. */
const formPolicy = (places: string): string =>
  STATUS_PAGE_CSP.replace("form-action 'none'", `form-action ${places}`);

/** What an address of one issue or pull request names, in the view of the account only. */
function entryOf(snapshot: StatusSnapshot, query: URLSearchParams): SnapshotEntry | undefined {
  if ([...query.keys()].sort().join() !== "kind,number,repo") return undefined;
  const { pullRequests, issues } = snapshot;
  return [...pullRequests.entries, ...issues.entries].find(
    ({ repository, kind, number }) =>
      repository === query.get("repo") &&
      kind === query.get("kind") &&
      String(number) === query.get("number"),
  );
}

/** The HTTP-independent site. Platform objects are mapped by the deploy adapter. */
export function createSite(ports: SitePorts): (request: SiteRequest) => Promise<SiteResponse> {
  const { transact } = ports;
  /** The status to show. Null: no report, or it is too old. */
  const present = async (now: Date): Promise<Shown | null> => {
    if (ports.read !== undefined) return { envelope: await ports.read() };
    if (transact === undefined) return null;
    const stored = await transact((value) => ({
      result:
        value !== null && now.getTime() - value.arrivedAt.getTime() < RETAIN_MS ? value : null,
    }));
    const parsed = stored === null ? null : parseEnvelope(stored.raw);
    return stored !== null && parsed?.ok === true
      ? { envelope: parsed.envelope, arrivedAt: stored.arrivedAt }
      : null;
  };
  /** Sends the browser to GitHub. `back`: where it goes on afterwards, always an address of this site. */
  const signIn = (now: Date, back = "/"): SiteResponse => {
    const { origin, githubClientId = "", sessionSecret = "" } = ports.settings;
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const until = String(now.getTime() + SIGNIN_MS);
    const fields = `${state}.${verifier}.${until}.${Buffer.from(back).toString("base64url")}`;
    // A browser drops a cookie that is larger, and the way back would fail without a word.
    if (fields.length > 3_800) return response(400, page(LOGIN_FAILED), HTML);
    const encoded = `${fields}.${mac(sessionSecret, "hail-signin-v1", fields)}`;
    const query = new URLSearchParams({
      client_id: githubClientId,
      redirect_uri: `${origin ?? ""}/callback`,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return response(302, "", {
      location: `https://github.com/login/oauth/authorize?${query.toString()}`,
      "set-cookie": cookie(SIGNIN_COOKIE, encoded, 600),
    });
  };
  const forApp = async (request: SiteRequest, secret: string): Promise<SiteResponse> => {
    const addresses = returnAddresses(ports.settings.appAddresses);
    if (addresses === null) {
      ports.log("site.app.failed", { setting: "HAIL_WEBSITE_APP_ADDRESSES" });
      return response(503);
    }
    const now = ports.now();
    const { method, path, headers, body } = request;
    const token = cookieValue(headers, SESSION_COOKIE);
    const account = parseSession(token, secret, now);
    const reply = await appRoute(
      {
        ...{ origin: ports.settings.origin ?? "", secret, allowed: addresses, log: ports.log },
        useOnce: (id, until) => ports.useOnce(`app:${id}`, until),
        view: async (reader, at) => {
          const shown = await present(at);
          if (shown === null) return "none";
          const snapshot = await ports.viewFor(shown.envelope, reader);
          const { arrivedAt } = shown;
          return snapshot && { snapshot, ...(arrivedAt === undefined ? {} : { arrivedAt }) };
        },
      },
      {
        ...{ method, path, headers, body, now },
        session: account === null || token === null ? null : { account, cookie: token },
      },
    );
    if (reply.signIn !== undefined) return signIn(now, reply.signIn);
    // A browser also asks the policy where the answer to a form may lead.
    const policy =
      reply.formTo === undefined
        ? {}
        : { "content-security-policy": formPolicy(`'self' ${reply.formTo}`) };
    return response(reply.status, reply.body ?? "", { ...reply.headers, ...policy });
  };
  return async (request) => {
    const { method, path } = request;
    if (path === "/snapshot" && transact === undefined) return response(404);
    const { changes } = ports;
    const settingMethods = changes === undefined ? undefined : SETTING_ROUTES.get(path);
    const appMethods = ports.settings.apps === true ? APP_ROUTES.get(path) : undefined;
    if (appMethods !== undefined) {
      if (!appMethods.includes(method)) return response(405, "", { allow: appMethods.join(", ") });
      if (missing(ports.settings, path).length > 0 || ports.settings.local === true)
        return response(503);
      try {
        return await forApp(request, ports.settings.sessionSecret ?? "");
      } catch {
        ports.log("site.app.failed");
        return response(503);
      }
    }
    if (
      ![
        "/snapshot",
        "/",
        "/item",
        "/copy",
        "/health",
        "/sign-in",
        "/callback",
        "/sign-out",
      ].includes(path) &&
      settingMethods === undefined
    )
      return response(404);
    const allowed = settingMethods ?? METHODS[path] ?? ["GET", "HEAD"];
    if (!allowed.includes(method)) return response(405, "", { allow: allowed.join(", ") });
    const absent = missing(ports.settings, path);
    if (absent.length > 0)
      return response(
        503,
        path === "/" ? `Missing settings: ${absent.join(", ")}` : "",
        path === "/callback" ? { "set-cookie": clearCookie(SIGNIN_COOKIE) } : {},
      );
    const secret = ports.settings.sessionSecret ?? "";
    const now = ports.now();
    if (path === "/snapshot" && transact !== undefined) {
      const raw = request.body ?? new Uint8Array();
      if (raw.byteLength > MAX_BYTES) {
        ports.log("site.report.refused", { status: 413 });
        return response(413);
      }
      let heardResults: SiteFacts["results"] = [];
      const result = await transact((stored) => {
        const fresh =
          stored !== null && now.getTime() - stored.arrivedAt.getTime() < RETAIN_MS ? stored : null;
        const verdict = receive({
          raw,
          headers: {
            time: request.headers["x-hail-time"] ?? "",
            signature: request.headers["x-hail-signature"] ?? "",
          },
          secrets: (ports.settings.pushSecrets ?? []).filter((item) => item.length >= 32),
          now,
          stored: fresh,
        });
        if (verdict.kind === "refused") return { result: verdict.status };
        heardResults = verdict.envelope.changes?.results ?? [];
        const next = {
          raw: new TextDecoder().decode(raw),
          readAt: verdict.envelope.readAt,
          arrivedAt: verdict.arrivedAt,
        };
        return { next, result: 204 };
      });
      ports.log(
        result === 204 ? "site.report.stored" : "site.report.refused",
        result === 204 ? undefined : { status: result },
      );
      if (result !== 204) return response(result);
      if (ports.changes === undefined) return response(result);
      try {
        await ports.changes.heard?.(heardResults);
      } catch {
        ports.log("site.changes.unnoted");
      }
      try {
        if (ports.changes.waiting === undefined) return response(result);
        return response(200, encodeAnswer(await ports.changes.waiting(now)), {
          "content-type": "application/json; charset=utf-8",
        });
      } catch {
        ports.log("site.changes.unread");
        return response(result);
      }
    }
    if (path === "/sign-in") return signIn(now);
    if (path === "/callback") {
      const clear = { "set-cookie": clearCookie(SIGNIN_COOKIE) };
      try {
        const url = new URL(`${ports.settings.origin}/callback?${request.headers["query"] ?? ""}`);
        const state = url.searchParams.get("state");
        const code = url.searchParams.get("code");
        const token = cookieValue(request.headers, SIGNIN_COOKIE);
        const bits = token?.split(".") ?? [];
        if (
          bits.length !== 5 ||
          bits[0] === undefined ||
          bits[1] === undefined ||
          bits[2] === undefined ||
          bits[3] === undefined ||
          bits[4] === undefined ||
          state === null ||
          code === null
        )
          throw new Error("refused");
        const fields = `${bits[0]}.${bits[1]}.${bits[2]}.${bits[3]}`;
        if (
          !constantEqual(state, bits[0]) ||
          !constantEqual(bits[4], mac(secret, "hail-signin-v1", fields)) ||
          Number(bits[2]) <= now.getTime()
        )
          throw new Error("refused");
        if (!(await ports.useOnce(`signin:${bits[0]}`, Number(bits[2]))).first)
          throw new Error("refused");
        const tokenReply = await ports.fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "user-agent": "hail-status-site",
          },
          body: JSON.stringify({
            client_id: ports.settings.githubClientId,
            client_secret: ports.settings.githubClientSecret,
            code,
            redirect_uri: `${ports.settings.origin}/callback`,
            code_verifier: bits[1],
          }),
        });
        const tokenJson: unknown = await tokenReply.json();
        if (
          !tokenReply.ok ||
          typeof tokenJson !== "object" ||
          tokenJson === null ||
          !("access_token" in tokenJson) ||
          typeof tokenJson.access_token !== "string"
        )
          throw new Error("refused");
        const accessToken = tokenJson.access_token;
        const userReply = await ports.fetch("https://api.github.com/user", {
          method: "GET",
          headers: {
            authorization: `Bearer ${accessToken}`,
            accept: "application/vnd.github+json",
            // GitHub refuses a request without one, and the platform sends none of its own.
            "user-agent": "hail-status-site",
          },
        });
        const userJson: unknown = await userReply.json();
        if (
          !userReply.ok ||
          typeof userJson !== "object" ||
          userJson === null ||
          !("id" in userJson) ||
          typeof userJson.id !== "number" ||
          !Number.isSafeInteger(userJson.id) ||
          userJson.id < 0
        )
          throw new Error("refused");
        ports.log("site.signin.done");
        return response(302, "", {
          location: Buffer.from(bits[3], "base64url").toString("utf8"),
          "set-cookie": [
            clearCookie(SIGNIN_COOKIE),
            cookie(SESSION_COOKIE, issueSession(String(userJson.id), secret, now), 43200),
          ],
        });
      } catch {
        ports.log("site.signin.failed");
        return response(400, page(LOGIN_FAILED), { ...HTML, ...clear });
      }
    }
    if (path === "/sign-out") {
      if (request.headers["origin"] !== ports.settings.origin) return response(403, "");
      return response(303, "", { location: "/", "set-cookie": clearCookie(SESSION_COOKIE) });
    }
    const account = parseSession(cookieValue(request.headers, SESSION_COOKIE), secret, now);
    if (account === null)
      return response(200, page('<p><a href="/sign-in">Sign in with GitHub</a></p>'), {
        "content-type": "text/html; charset=utf-8",
      });
    let shown: Shown | null;
    try {
      shown = await present(now);
    } catch {
      ports.log("site.read.failed");
      return response(503, page("<p>The status could not be read.</p>"), HTML);
    }
    if (shown === null) return response(200, page("<p>No report has arrived.</p>"), HTML);
    const { envelope, arrivedAt } = shown;
    const snapshot = await ports.viewFor(envelope, account);
    if (snapshot === null)
      return response(403, page(` <p>This account has no view.</p><p>Account: ${account}</p>`), {
        "content-type": "text/html; charset=utf-8",
      });
    const footer = html`<form method="post" action="/sign-out">
      <button type="submit">Sign out</button>
    </form>`;
    const options = { now, footer, ...(arrivedAt === undefined ? {} : { arrivedAt }) };
    const query = new URLSearchParams(request.headers["query"] ?? "");
    if (changes !== undefined && settingMethods !== undefined) {
      const facts = envelope.changes ?? null;
      if (facts === null) return response(404, page("<p>Not found.</p>"), HTML);
      const { origin = "" } = ports.settings;
      const { key, keep, history } = changes;
      const token = cookieValue(request.headers, SESSION_COOKIE) ?? "";
      let reply;
      try {
        reply = await settingRoute(
          { origin, secret, key, keep, history, log: ports.log },
          {
            ...{ path, query, headers: request.headers, body: request.body, now, facts, footer },
            snapshot,
            session: { account, cookie: token },
            stale: tooOld(snapshot, now, arrivedAt),
          },
        );
      } catch {
        ports.log("site.change.failed");
        return response(503, page("<p>This did not work. Try again.</p>"), HTML);
      }
      return reply.location === undefined
        ? response(reply.status, reply.body, {
            ...HTML,
            "content-security-policy": formPolicy("'self'"),
          })
        : response(reply.status, "", { location: reply.location });
    }
    let body: string;
    if (path === "/copy") {
      const about = [...query.keys()].length === 0 ? undefined : entryOf(snapshot, query);
      if (about === undefined && [...query.keys()].length > 0)
        return response(404, page("<p>Not found.</p>"), HTML);
      const given = { now, ...(arrivedAt === undefined ? {} : { arrivedAt }) };
      body = copyPage(
        statusText(snapshot, { ...given, ...(about === undefined ? {} : { about }) }),
        footer,
      );
    } else if (path === "/item") {
      const entry = entryOf(snapshot, query);
      // The same answer for what is not there and for what this account may not see.
      if (entry === undefined) return response(404, page("<p>Not found.</p>"), HTML);
      body = itemPage(snapshot, entry, {
        ...options,
        mayChange: mayChange(envelope.changes, account)?.includes(entry.repository) === true,
      });
    } else if (path === "/health") {
      body = healthPage(snapshot, options);
    } else {
      // It only narrows the view that was chosen for the account.
      const repo = query.get("repo");
      const settings = ports.changes !== undefined && mayChange(envelope.changes, account) !== null;
      body = statusPage(snapshot, { ...options, settings, ...(repo === null ? {} : { repo }) });
    }
    return response(200, body, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": formPolicy("'self'"),
    });
  };
}
