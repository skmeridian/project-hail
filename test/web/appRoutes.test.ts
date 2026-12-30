import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { storeWith } from "./support/sqliteSiteStore.js";
import type { SnapshotEntry } from "../../src/core/statusSnapshot.js";
import { createSite } from "../../src/web/site.js";
import type { SitePorts, SiteResponse, SiteSettings } from "../../src/web/site.js";
import type { Envelope } from "../../src/web/wire.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const ORIGIN = "https://status.example.invalid";
const RETURN = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "invented-verifier-".repeat(3);
const SETTINGS: SiteSettings = {
  ...{ origin: ORIGIN, sessionSecret: "an invented session secret for local tests only" },
  ...{ githubClientId: "invented-client", githubClientSecret: "invented-value", apps: true },
};
const entry: SnapshotEntry = {
  ...{ repository: "octo-org/widgets", number: 7, kind: "issue", state: "needs-you" },
  place: null,
  order: null,
  ...{ who: "maintainer", cause: "An invented reason.", code: null, assumed: false },
  ...{ since: NOW, next: null, doingSince: null, reviews: [], command: "bot:approve" },
  ...{ shadow: null, waitsFor: null, pullRequest: null, parent: null, part: null, parts: [] },
  ...{ runs: [], usage: { runs: 0, tokens: 0, costUsd: null, unpriced: 0 } },
};
const list = (entries: SnapshotEntry[]) => ({
  ...{ total: entries.length, shown: entries.length, counts: {}, entries },
});
const envelope: Envelope = {
  ...{ schema: 1, readAt: NOW, everySeconds: 60 },
  views: [
    {
      readers: ["101"],
      snapshot: {
        ...{ schema: 1, readAt: NOW, everySeconds: 60, health: null },
        worker: { state: "running", lastSign: NOW },
        ...{ pullRequests: list([]), issues: list([entry]) },
      },
    },
  ],
};

/** A site, and a browser that keeps its cookies. `reader`: the GitHub account of the person. */
function world(settings: Partial<SiteSettings> = {}, reader = 101) {
  const used = new Map<string, number>();
  const logs: string[] = [];
  let present = envelope;
  const ports: SitePorts = {
    settings: { ...SETTINGS, ...settings },
    now: () => NOW,
    read: () => Promise.resolve(present),
    useOnce: (id) => {
      const usedAt = used.get(id);
      used.set(id, usedAt ?? NOW.getTime());
      return Promise.resolve({ first: usedAt === undefined, usedAt: usedAt ?? NOW.getTime() });
    },
    viewFor: ({ views }, account) =>
      Promise.resolve(views.find(({ readers }) => readers.includes(account))?.snapshot ?? null),
    fetch: (url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(url.endsWith("/user") ? { id: reader } : { access_token: "invented" }),
      }),
    log: (event, fields) => logs.push(JSON.stringify([event, fields])),
  };
  const site = createSite(ports);
  const jar = new Map<string, string>();
  const call = (method: string, address: string, headers = {}, body?: string) => {
    const { pathname, search } = new URL(address, ORIGIN);
    return site({
      ...{ method, path: pathname, headers: { query: search.slice(1), ...headers } },
      ...(body === undefined ? {} : { body: new TextEncoder().encode(body) }),
    });
  };
  const browse = async (method: string, address: string, body?: string): Promise<SiteResponse> => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const reply = await call(method, address, { cookie, origin: ORIGIN }, body);
    for (const set of [reply.headers["set-cookie"] ?? []].flat()) {
      const [name = "", value = ""] = (set.split(";")[0] ?? "").split("=");
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return reply;
  };
  const register = async () => {
    const body = { redirect_uris: [RETURN], token_endpoint_auth_method: "none" };
    const reply = await call("POST", "/register", {}, JSON.stringify(body));
    return (JSON.parse(String(reply.body)) as { client_id: string }).client_id;
  };
  const askFor = (clientId: string) =>
    `/authorize?${new URLSearchParams({
      ...{ client_id: clientId, redirect_uri: RETURN, response_type: "code", state: "s" },
      code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
      ...{ code_challenge_method: "S256", resource: `${ORIGIN}/mcp` },
    }).toString()}`;
  /** Signs in at GitHub, which sends the browser back, and follows it to where it wanted to go. */
  const signIn = async (first: SiteResponse) => {
    const state = new URL(String(first.headers["location"])).searchParams.get("state") ?? "";
    const back = await browse("GET", `/callback?code=one&state=${state}`);
    return String(back.headers["location"]);
  };
  const connect = async () => {
    const id = await register();
    const first = await browse("GET", askFor(id));
    const page = first.status === 302 ? await browse("GET", await signIn(first)) : first;
    const consent = /name="consent" value="([^"]+)"/u.exec(String(page.body))?.[1] ?? "";
    return { id, page, consent };
  };
  const decide = (consent: string, decision: string) =>
    browse("POST", "/authorize", new URLSearchParams({ consent, decision }).toString());
  const token = async () => {
    const { id, consent } = await connect();
    const location = String((await decide(consent, "allow")).headers["location"]);
    const form = new URLSearchParams({
      ...{ grant_type: "authorization_code", client_id: id, redirect_uri: RETURN },
      ...{ code: new URL(location).searchParams.get("code") ?? "", code_verifier: VERIFIER },
    });
    const reply = await call("POST", "/token", {}, form.toString());
    return (JSON.parse(String(reply.body)) as { access_token: string }).access_token;
  };
  const ask = (access: string, given: object = {}) => {
    const params = { name: "hail_status", arguments: given };
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
    return call("POST", "/mcp", { authorization: `Bearer ${access}` }, JSON.stringify(message));
  };
  return {
    ...{ call, browse, jar, logs, register, askFor, connect, decide, token, ask },
    report: (next: Envelope) => (present = next),
  };
}

describe("chat apps at the status site", () => {
  it("connects an app: sign in, allow, exchange, ask", async () => {
    const w = world();
    const unknown = await w.call("POST", "/mcp", {}, "{}");
    assert.equal(unknown.status, 401);
    const place = /resource_metadata="([^"]+)"/u.exec(String(unknown.headers["www-authenticate"]));
    const resource = await w.call("GET", place?.[1] ?? "");
    assert.match(String(resource.body), /"authorization_servers":\["https:\/\/status/u);
    const server = await w.call("GET", "/.well-known/oauth-authorization-server");
    assert.match(String(server.body), /"registration_endpoint"/u);

    const { page, consent } = await w.connect();
    assert.equal(page.status, 200);
    assert.match(String(page.body), /Let Claude read the status of Hail\?[^]*101[^]*claude\.ai/u);
    assert.match(
      String(page.headers["content-security-policy"]),
      /form-action 'self' https:\/\/claude\.ai;/u,
    );
    const agreed = await w.decide(consent, "allow");
    assert.equal(agreed.status, 303);
    assert.match(String(agreed.headers["location"]), /^https:\/\/claude\.ai\/[^?]+\?code=/u);

    const access = await w.token();
    const answer = await w.ask(access, { number: 7 });
    assert.equal(answer.status, 200);
    assert.match(String(answer.body), /octo-org\/widgets#7 \(Issue\): Needs a person/u);
    assert.doesNotMatch(String(answer.body), /bot:approve/u);
    assert.equal(answer.headers["cache-control"], "no-store");
    const said = w.logs.join("");
    assert.doesNotMatch(said, /widgets|101|claude/u);
    for (const event of ["registered", "allowed", "connected", "answered"])
      assert.ok(said.includes(`site.app.${event}`), event);
  });

  it("asks a person who is signed in only for the consent, and takes a no", async () => {
    const w = world();
    const { consent, id } = await w.connect();
    const page = await w.browse("GET", w.askFor(id));
    assert.equal(page.status, 200);
    const denied = new URL(String((await w.decide(consent, "deny")).headers["location"]));
    assert.equal(denied.searchParams.get("error"), "access_denied");
    assert.equal(denied.searchParams.get("code"), null);
  });

  it("takes a consent only from the page of this site, in the browser that saw it", async () => {
    const w = world();
    const { consent } = await w.connect();
    const body = new URLSearchParams({ consent, decision: "allow" }).toString();
    const cookie = `__Host-hail=${w.jar.get("__Host-hail") ?? ""}`;
    const statusOf = async (headers: object, sent = body) =>
      (await w.call("POST", "/authorize", headers, sent)).status;
    assert.equal(await statusOf({ cookie, origin: "https://example.invalid" }), 403);
    assert.equal(await statusOf({ cookie }), 403);
    assert.equal(await statusOf({ origin: ORIGIN }), 403);
    assert.equal(await statusOf({ cookie, origin: ORIGIN }, "decision=allow"), 400);
    const other = world();
    await other.connect();
    assert.equal(
      (await other.decide(consent, "allow")).status,
      303,
      "the same second, the same account",
    );
    const stranger = world({}, 102);
    await stranger.browse("GET", "/");
    assert.equal((await stranger.decide(consent, "allow")).status, 403);
    assert.equal(await statusOf({ cookie, origin: ORIGIN }), 303);
  });

  it("does not connect an account that may read nothing", async () => {
    const { page, consent } = await world({}, 102).connect();
    assert.deepEqual([page.status, consent], [403, ""]);
    assert.match(String(page.body), /Account: 102/u);
  });

  it("answers no more when the reader was taken off the list", async () => {
    const w = world();
    const access = await w.token();
    w.report({ ...envelope, views: [] });
    const body = String((await w.ask(access)).body);
    assert.match(body, /may not read Hail's status/u);
    assert.doesNotMatch(body, /widgets/u);
  });

  it("takes neither a cookie for a token nor a token for a cookie", async () => {
    const w = world();
    const access = await w.token();
    const cookie = w.jar.get("__Host-hail") ?? "";
    assert.equal((await w.ask(cookie)).status, 401);
    const page = await w.call("GET", "/", { cookie: `__Host-hail=${access}` });
    assert.match(String(page.body), /Sign in with GitHub/u);
  });

  it("sends nobody anywhere for an app it does not know", async () => {
    const w = world();
    const reply = await w.browse("GET", w.askFor("x"));
    assert.deepEqual([reply.status, reply.headers["location"]], [400, undefined]);
    assert.doesNotMatch(String(reply.body), /claude\.ai/u);
  });

  it("is not there unless it is switched on, and never at localhost", async () => {
    for (const path of ["/register", "/token", "/mcp", "/authorize"])
      assert.equal((await world({ apps: false }).call("POST", path)).status, 404);
    const local = world({ origin: "http://localhost:8081", local: true });
    assert.equal((await local.call("POST", "/mcp", {}, "{}")).status, 503);
  });

  it("refuses other methods, large bodies and what is no JSON", async () => {
    const w = world();
    assert.equal((await w.call("GET", "/mcp")).status, 405);
    assert.equal((await w.call("GET", "/token")).status, 405);
    assert.equal((await w.call("POST", "/register", {}, "x".repeat(70_000))).status, 413);
    const authorization = `Bearer ${await w.token()}`;
    const broken = await w.call("POST", "/mcp", { authorization }, "{");
    assert.equal(broken.status, 400);
    assert.match(String(broken.body), /-32700/u);
  });
});

describe("the addresses of chat apps", () => {
  const gemini = "https://oauth-redirect.googleusercontent.com/r/invented_1";
  const wish = (address: string) => JSON.stringify({ redirect_uris: [address] });

  it("shows the whole address that the answer goes to", async () => {
    const { page } = await world().connect();
    const texts = String(page.body).split(/[<>]/u);
    assert.ok(texts.some((text) => text === RETURN));
  });

  it("logs the refused address of a known vendor only, so that the operator can list it", async () => {
    const w = world();
    assert.equal((await w.call("POST", "/register", {}, wish(gemini))).status, 400);
    assert.equal(w.logs.at(-1), JSON.stringify(["site.app.refused", { address: gemini }]));
    await w.call("POST", "/register", {}, wish("https://example.invalid/x"));
    assert.equal(w.logs.at(-1), JSON.stringify(["site.app.refused", null]));
    const listed = world({ appAddresses: gemini });
    assert.equal((await listed.call("POST", "/register", {}, wish(gemini))).status, 201);
  });

  it("answers no app when the list cannot be read", async () => {
    const w = world({ appAddresses: "https://*.example.invalid/r" });
    assert.equal((await w.call("POST", "/register", {}, wish(RETURN))).status, 503);
    assert.match(String(w.logs.at(-1)), /HAIL_WEBSITE_APP_ADDRESSES/u);
  });
});

describe("chat apps at Cloudflare", () => {
  const post = (path: string, body: string, headers = {}) =>
    new Request(`${ORIGIN}${path}`, { method: "POST", body, headers });

  it("hands the body and the headers of an app on, only when switched on", async () => {
    const body = JSON.stringify({ redirect_uris: [RETURN] });
    assert.equal((await storeWith({}).fetch(post("/register", body))).status, 404);
    const store = storeWith({ HAIL_WEBSITE_APPS: "on" });
    assert.equal((await store.fetch(post("/register", body))).status, 201);
    const own = "https://chatgpt.com/connector/oauth/invented";
    const wish = JSON.stringify({ redirect_uris: [own] });
    assert.equal((await store.fetch(post("/register", wish))).status, 400);
    const open = storeWith({ HAIL_WEBSITE_APPS: "on", HAIL_WEBSITE_APP_ADDRESSES: own });
    assert.equal((await open.fetch(post("/register", wish))).status, 201);
    assert.equal((await store.fetch(post("/register", "x".repeat(70_000)))).status, 413);
    const basic = { authorization: "Basic eDp5" };
    assert.equal((await store.fetch(post("/token", "grant_type=x", basic))).status, 401);
  });

  it("lets a sign-in end once", async () => {
    const store = storeWith({});
    const start = await store.fetch(new Request(`${ORIGIN}/sign-in`));
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const real = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (url) => {
      asked += 1;
      const user = (url instanceof Request ? url.url : String(url)).endsWith("/user");
      return Promise.resolve(Response.json(user ? { id: 101 } : { access_token: "invented" }));
    };
    try {
      const back = () =>
        store.fetch(
          new Request(`${ORIGIN}/callback?code=one&state=${state}`, { headers: { cookie } }),
        );
      const [first, second] = [await back(), await back()];
      assert.deepEqual([first.status, first.headers.get("location")], [302, "/"]);
      assert.deepEqual([second.status, asked], [400, 2]);
    } finally {
      globalThis.fetch = real;
    }
  });
});
