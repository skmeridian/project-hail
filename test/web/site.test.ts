import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import type { StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { createSite } from "../../src/web/site.js";
import type { SitePorts, Stored } from "../../src/web/site.js";
import { signBody } from "../../src/web/signature.js";
import { fitEnvelope } from "../../src/web/wire.js";
import { MAX_BYTES } from "../../src/web/wire.js";
import type { Envelope } from "../../src/web/wire.js";
import worker, { HailSiteStore } from "../../deploy/cloudflare/worker.js";
import type {
  CloudflareDurableObjectState,
  CloudflareEnv,
} from "../../deploy/cloudflare/runtime.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const PUSH_KEY = "an invented push secret for local tests only";
const SESSION_KEY = "an invented session secret for local tests only";
const entry: StatusSnapshot["pullRequests"]["entries"][number] = {
  repository: "octo-org/widgets",
  number: 7,
  state: "needs-you",
  who: "author",
  cause: "A review needs an answer.",
  code: null,
  assumed: false,
  since: NOW,
  next: null,
  doingSince: null,
  reviews: [],
  command: null,
  kind: "pull-request",
  shadow: true,
  waitsFor: null,
  pullRequest: null,
  parent: null,
  part: null,
  parts: [],
};
const snapshot: StatusSnapshot = {
  schema: 1,
  readAt: NOW,
  everySeconds: 60,
  worker: { state: "unknown", lastSign: null },
  pullRequests: { total: 1, shown: 1, counts: { "needs-you": 1 }, entries: [entry] },
  issues: { total: 0, shown: 0, counts: {}, entries: [] },
};

function setup(
  options: {
    readonly pushSecrets?: readonly string[];
    readonly missingSettings?: boolean;
    readonly sessionSecret?: string;
    readonly githubClientId?: string;
    readonly githubClientSecret?: string;
  } = {},
): {
  readonly site: ReturnType<typeof createSite>;
  readonly logs: string[];
  readonly read: () => Stored | null;
  readonly setNow: (next: Date) => void;
} {
  let stored: Stored | null = null;
  let time = NOW;
  let transactionTail = Promise.resolve();
  const used = new Set<string>();
  const logs: string[] = [];
  const ports: SitePorts = {
    settings: options.missingSettings
      ? {}
      : {
          origin: "https://status.example.invalid",
          pushSecrets: options.pushSecrets ?? [PUSH_KEY],
          sessionSecret: options.sessionSecret ?? SESSION_KEY,
          githubClientId: options.githubClientId ?? "invented-client",
          githubClientSecret: options.githubClientSecret ?? "invented-client-secret",
        },
    now: () => time,
    transact: async <T>(
      decide: (value: Stored | null) => { readonly next?: Stored; readonly result: T },
    ) => {
      const previous = transactionTail;
      let unlock = () => {};
      transactionTail = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      await previous;
      try {
        const choice = decide(stored);
        if (choice.next !== undefined) stored = choice.next;
        return choice.result;
      } finally {
        unlock();
      }
    },
    consumeSignin: (state) => {
      if (used.has(state)) return Promise.resolve(false);
      used.add(state);
      return Promise.resolve(true);
    },
    viewFor: (envelope, account) =>
      Promise.resolve(
        envelope.views.find((view) => view.readers.includes(account))?.snapshot ?? null,
      ),
    fetch: (url, init) => {
      assert.match(
        init.headers?.["user-agent"] ?? "",
        /\S/u,
        "GitHub refuses a request without one",
      );
      return Promise.resolve(
        url.endsWith("/access_token")
          ? { ok: true, json: () => Promise.resolve({ access_token: "ephemeral-token" }) }
          : { ok: true, json: () => Promise.resolve({ id: 101 }) },
      );
    },
    log: (event) => logs.push(event),
  };
  return {
    site: createSite(ports),
    logs,
    read: () => stored,
    setNow: (next) => {
      time = next;
    },
  };
}

async function sessionCookie(site: ReturnType<typeof createSite>): Promise<string> {
  const signin = await site({ method: "GET", path: "/sign-in", headers: {} });
  const state = new URL(signin.headers["location"] ?? "").searchParams.get("state");
  const cookie = cookieHeader(signin, "__Host-hail-signin");
  assert.ok(state && cookie);
  const callback = await site({
    method: "GET",
    path: "/callback",
    headers: { cookie, query: `code=one&state=${state}` },
  });
  const session = cookieHeader(callback, "__Host-hail");
  assert.ok(session);
  return session;
}

function cookieHeader(
  response: Awaited<ReturnType<ReturnType<typeof createSite>>>,
  name: string,
): string | undefined {
  const value = response.headers["set-cookie"];
  const cookies = typeof value === "string" ? [value] : (value ?? []);
  return cookies.find((item) => item.startsWith(`${name}=`))?.split(";")[0];
}

function envelope(at: Date, account = "101"): string {
  return fitEnvelope((): Envelope => ({
    schema: 1,
    readAt: at,
    everySeconds: 60,
    views: [{ readers: [account], snapshot: { ...snapshot, readAt: at } }],
  }));
}

describe("website site core", () => {
  it("takes the sender's signed fitEnvelope bytes and renders only the named view", async () => {
    const app = setup();
    const raw = new TextEncoder().encode(envelope(NOW));
    const signed = signBody(PUSH_KEY, NOW, raw);
    assert.equal(
      (
        await app.site({
          method: "PUT",
          path: "/snapshot",
          headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
          body: raw,
        })
      ).status,
      204,
    );
    assert.equal(app.read()?.raw, new TextDecoder().decode(raw));
    const signin = await app.site({ method: "GET", path: "/sign-in", headers: {} });
    const state = new URL(signin.headers["location"] ?? "").searchParams.get("state");
    const cookie = cookieHeader(signin, "__Host-hail-signin");
    assert.ok(state && cookie);
    const verifier = cookie.slice("__Host-hail-signin=".length).split(".")[1];
    const authUrl = new URL(signin.headers["location"] ?? "");
    assert.ok(verifier);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(
      authUrl.searchParams.get("code_challenge"),
      createHash("sha256").update(verifier).digest("base64url"),
    );
    assert.equal(authUrl.searchParams.has("scope"), false);
    assert.match(String(signin.headers["set-cookie"]), /HttpOnly/u);
    assert.match(String(signin.headers["set-cookie"]), /Path=\/; HttpOnly; Secure; SameSite=Lax/u);
    const callback = await app.site({
      method: "GET",
      path: "/callback",
      headers: { cookie, query: `code=one&state=${state}` },
    });
    assert.ok(Array.isArray(callback.headers["set-cookie"]));
    assert.match(String(callback.headers["set-cookie"]), /__Host-hail-signin=; Max-Age=0/u);
    const session = cookieHeader(callback, "__Host-hail");
    assert.ok(session);
    const page = await app.site({ method: "GET", path: "/", headers: { cookie: session } });
    assert.equal(page.status, 200);
    assert.match(
      String(page.body),
      /No report|Hail is running|Hail is not running|It is not known/u,
    );
    assert.match(String(page.body), /octo-org\/widgets#7/u);
    const only = async (query: string) =>
      String(
        (await app.site({ method: "GET", path: "/", headers: { cookie: session, query } })).body,
      );
    assert.match(await only("repo=octo-org%2Fwidgets"), /octo-org\/widgets#7/u);
    assert.doesNotMatch(await only("repo=octo-org%2Fgadgets"), /octo-org\/widgets#7/u);
    assert.deepEqual(app.logs, ["site.report.stored", "site.signin.done"]);
  });

  it("refuses an older concurrent report after the newer one has committed", async () => {
    const app = setup();
    const olderAt = new Date(NOW.getTime() - 1_000);
    const older = new TextEncoder().encode(envelope(olderAt));
    const newer = new TextEncoder().encode(envelope(NOW));
    const send = (raw: Uint8Array) => {
      const signed = signBody(PUSH_KEY, NOW, raw);
      return app.site({
        method: "PUT",
        path: "/snapshot",
        headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
        body: raw,
      });
    };
    const results = await Promise.all([send(newer), send(older)]);
    assert.deepEqual(
      results.map(({ status }) => status),
      [204, 409],
    );
    assert.equal(app.read()?.readAt.getTime(), NOW.getTime());
  });

  it("returns secure headers, method failures and a missing-settings list", async () => {
    const app = setup();
    const response = await app.site({ method: "GET", path: "/", headers: {} });
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["x-robots-tag"], "noindex");
    assert.equal(response.headers["referrer-policy"], "same-origin");
    assert.equal(response.headers["strict-transport-security"], "max-age=31536000");
    assert.match(
      String(response.headers["content-security-policy"] ?? ""),
      /frame-ancestors 'none'/u,
    );
    assert.equal((await app.site({ method: "POST", path: "/", headers: {} })).status, 405);
    assert.equal((await app.site({ method: "GET", path: "/unknown", headers: {} })).status, 404);
    const missing = await setup({ missingSettings: true }).site({
      method: "GET",
      path: "/",
      headers: {},
    });
    assert.equal(missing.status, 503);
    assert.match(String(missing.body), /HAIL_WEBSITE_ORIGIN/u);
    assert.match(String(missing.body), /HAIL_WEBSITE_SESSION_SECRET/u);
    assert.doesNotMatch(String(missing.body), /invented-client-secret/u);
  });

  it("rejects wrong push secrets and accepts the second rotation secret", async () => {
    const nextKey = "an invented next push secret for local tests";
    const body = new TextEncoder().encode(envelope(NOW));
    const oldSignature = signBody(PUSH_KEY, NOW, body);
    const wrong = await setup({ pushSecrets: [nextKey] }).site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": oldSignature.time, "x-hail-signature": oldSignature.signature },
      body,
    });
    assert.equal(wrong.status, 401);
    const nextSignature = signBody(nextKey, NOW, body);
    const accepted = await setup({ pushSecrets: [PUSH_KEY, nextKey] }).site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": nextSignature.time, "x-hail-signature": nextSignature.signature },
      body,
    });
    assert.equal(accepted.status, 204);
  });

  it("rejects forged, expired, foreign-purpose and cut session cookies", async () => {
    const app = setup();
    const signin = await app.site({ method: "GET", path: "/sign-in", headers: {} });
    const signinCookie = cookieHeader(signin, "__Host-hail-signin")?.replace(
      "__Host-hail-signin=",
      "",
    );
    const valid = await sessionCookie(app.site);
    assert.ok(signinCookie);
    for (const token of [
      "broken",
      valid.slice(0, -2),
      valid.replace(/\\.[^.]+$/u, ".bad"),
      `101.1.2.${"a".repeat(64)}`,
      signinCookie,
    ]) {
      const result = await app.site({
        method: "GET",
        path: "/",
        headers: { cookie: `__Host-hail=${token}` },
      });
      assert.equal(result.status, 200);
      assert.match(String(result.body), /Sign in with GitHub/u);
    }
    const fields = valid.slice("__Host-hail=".length).split(".");
    const expired = `${fields[0]}.${fields[1]}.${String(NOW.getTime() + 12 * 60 * 60_000)}.${fields[3]}`;
    app.setNow(new Date(NOW.getTime() + 13 * 60 * 60_000));
    assert.match(
      String(
        (
          await app.site({
            method: "GET",
            path: "/",
            headers: { cookie: `__Host-hail=${expired}` },
          })
        ).body,
      ),
      /Sign in with GitHub/u,
    );
  });

  it("does not serve pages while a setting is empty or the session secret signs reports too", async () => {
    for (const wrong of [
      { sessionSecret: PUSH_KEY },
      { sessionSecret: SESSION_KEY, pushSecrets: [PUSH_KEY, SESSION_KEY] },
      { githubClientId: "" },
      { githubClientSecret: "" },
    ]) {
      const page = await setup(wrong).site({ method: "GET", path: "/", headers: {} });
      assert.equal(page.status, 503, Object.keys(wrong).join());
    }
  });

  it("takes reports but shows nobody anything while the session secret is missing", async () => {
    const app = setup({ sessionSecret: "" });
    const raw = new TextEncoder().encode(envelope(NOW));
    const signed = signBody(PUSH_KEY, NOW, raw);
    const headers = { "x-hail-time": signed.time, "x-hail-signature": signed.signature };
    const put = await app.site({ method: "PUT", path: "/snapshot", headers, body: raw });
    assert.equal(put.status, 204);
    for (const path of ["/", "/sign-in", "/callback"])
      assert.equal((await app.site({ method: "GET", path, headers: {} })).status, 503);
  });

  it("shows only a missing-view message and rejects foreign-origin sign-out", async () => {
    const app = setup();
    for (const [at, account] of [
      [NOW, "101"],
      [new Date(NOW.getTime() + 1_000), "202"],
    ] as const) {
      const body = new TextEncoder().encode(envelope(at, account));
      const signed = signBody(PUSH_KEY, NOW, body);
      await app.site({
        method: "PUT",
        path: "/snapshot",
        headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
        body,
      });
    }
    const page = await app.site({
      method: "GET",
      path: "/",
      headers: { cookie: await sessionCookie(app.site) },
    });
    assert.equal(page.status, 403);
    assert.match(String(page.body), /account has no view/u);
    assert.match(String(page.body), /Account: 101/u);
    assert.doesNotMatch(String(page.body), /202/u);
    assert.doesNotMatch(String(page.body), /octo-org\/widgets/u);
    assert.equal(
      (
        await app.site({
          method: "POST",
          path: "/sign-out",
          headers: { origin: "https://foreign.example.invalid" },
        })
      ).status,
      403,
    );
    // A browser sends the origin of the form only when the page's policy lets it,
    // and follows an answer only to an address the page allows for forms.
    assert.equal(page.headers["referrer-policy"], "same-origin");
    const own = { origin: "https://status.example.invalid" };
    const out = await app.site({ method: "POST", path: "/sign-out", headers: own });
    assert.deepEqual([out.status, out.headers["location"]], [303, "/"]);
  });

  it("stops reading an oversized streaming report", async () => {
    let cancelled = false;
    const state = {
      storage: { sql: { exec: () => ({ toArray: () => [] }) } },
    } as unknown as CloudflareDurableObjectState;
    const store = new HailSiteStore(state, {} as CloudflareEnv);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_BYTES + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await store.fetch(
      new Request("https://status.example.invalid/snapshot", {
        method: "PUT",
        body: stream,
        duplex: "half",
      }),
    );
    assert.equal(result.status, 413);
    assert.equal(cancelled, true);
  });

  it("clears callback cookies and consumes state exactly once", async () => {
    const app = setup();
    const signin = await app.site({ method: "GET", path: "/sign-in", headers: {} });
    const state = new URL(signin.headers["location"] ?? "").searchParams.get("state");
    const cookie = cookieHeader(signin, "__Host-hail-signin");
    assert.ok(state && cookie);
    const missing = await app.site({
      method: "GET",
      path: "/callback",
      headers: { cookie, query: "code=one" },
    });
    assert.match(String(missing.headers["set-cookie"] ?? ""), /Max-Age=0/u);
    const wrong = await app.site({
      method: "GET",
      path: "/callback",
      headers: { cookie, query: "code=one&state=wrong" },
    });
    assert.equal(wrong.status, 400);
    assert.match(String(wrong.headers["content-type"]), /^text\/html/u);
    const first = await app.site({
      method: "GET",
      path: "/callback",
      headers: { cookie, query: `code=one&state=${state}` },
    });
    assert.equal(first.status, 302);
    const second = await app.site({
      method: "GET",
      path: "/callback",
      headers: { cookie, query: `code=one&state=${state}` },
    });
    assert.equal(second.status, 400);
    assert.doesNotMatch(
      JSON.stringify(app.logs),
      /ephemeral-token|invented-client-secret|code=one/u,
    );
  });

  it("treats a report older than 24 hours as absent", async () => {
    const app = setup();
    const raw = new TextEncoder().encode(envelope(NOW));
    const signed = signBody(PUSH_KEY, NOW, raw);
    assert.equal(
      (
        await app.site({
          method: "PUT",
          path: "/snapshot",
          headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
          body: raw,
        })
      ).status,
      204,
    );
    app.setNow(new Date(NOW.getTime() + 24 * 60 * 60_000 + 1));
    const page = await app.site({
      method: "GET",
      path: "/",
      headers: { cookie: await sessionCookie(app.site) },
    });
    assert.match(String(page.body), /No report has arrived/u);
  });

  it("imports the worker and forwards through fake platform bindings", async () => {
    let passed = false;
    const stub = {
      fetch: () => {
        passed = true;
        return Promise.resolve(new Response("ok"));
      },
    };
    const result = await worker.fetch(new Request("https://status.example.invalid/"), {
      HAIL_SITE: { idFromName: () => ({}), get: () => stub },
    });
    assert.equal(await result.text(), "ok");
    assert.equal(passed, true);
    assert.equal(typeof HailSiteStore, "function");
  });
});
