import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import type { StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { createSite } from "../../src/web/site.js";
import { itemPage } from "../../src/web/itemPage.js";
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
import {
  changeCount,
  insertChange,
  storeWith,
  storedChangeState,
} from "./support/sqliteSiteStore.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const PUSH_KEY = "an invented push secret for local tests only";
const SESSION_KEY = "an invented session secret for local tests only";
const entry: StatusSnapshot["pullRequests"]["entries"][number] = {
  repository: "octo-org/widgets",
  number: 7,
  place: null,
  order: null,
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
  runs: [],
  usage: { runs: 0, tokens: 0, costUsd: null, unpriced: 0 },
};
const snapshot: StatusSnapshot = {
  schema: 1,
  readAt: NOW,
  everySeconds: 60,
  worker: { state: "unknown", lastSign: null },
  pullRequests: { total: 1, shown: 1, counts: { "needs-you": 1 }, entries: [entry] },
  issues: { total: 0, shown: 0, counts: {}, entries: [] },
  health: null,
};

function setup(
  options: {
    readonly pushSecrets?: readonly string[];
    readonly missingSettings?: boolean;
    readonly sessionSecret?: string;
    readonly githubClientId?: string;
    readonly githubClientSecret?: string;
    readonly directRead?: Envelope;
    readonly waiting?: () => Promise<
      readonly { readonly id: string; readonly raw: string; readonly signature: string }[]
    >;
    readonly failingWaiting?: boolean;
    readonly failingHeard?: boolean;
    readonly events?: string[];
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
    ...(options.directRead === undefined
      ? {}
      : { read: () => Promise.resolve(options.directRead as Envelope) }),
    ...(options.waiting === undefined &&
    options.failingWaiting !== true &&
    options.failingHeard !== true
      ? {}
      : {
          changes: {
            key: `ed25519-private:${Buffer.alloc(32, 1).toString("base64url")}`,
            keep: () => Promise.resolve("kept"),
            history: () => Promise.resolve([]),
            heard: () => {
              options.events?.push("heard");
              if (options.failingHeard === true) return Promise.reject(new Error("unavailable"));
              return Promise.resolve();
            },
            waiting: () => {
              options.events?.push("waiting");
              return options.failingWaiting === true
                ? Promise.reject(new Error("unreadable"))
                : Promise.resolve(options.waiting?.() ?? []);
            },
          },
        }),
    useOnce: (id) => {
      const first = !used.has(id);
      used.add(id);
      return Promise.resolve({ first, usedAt: NOW.getTime() });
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

function envelope(
  at: Date,
  account = "101",
  view = snapshot,
  changes?: Envelope["changes"],
): string {
  return fitEnvelope((): Envelope => ({
    schema: 1,
    readAt: at,
    everySeconds: 60,
    views: [{ readers: [account], snapshot: { ...view, readAt: at } }],
    ...(changes === undefined ? {} : { changes }),
  }));
}

describe("website site core", () => {
  it("offers recent waiting changes oldest first, caps at twenty, and retains rows for 30 days", async () => {
    const disabled = storeWith({});
    const enabled = storeWith({ HAIL_WEBSITE_CHANGES: "on" });
    const now = Date.now();
    for (let index = 0; index < 22; index += 1) {
      const number = String(index + 1).padStart(12, "0");
      insertChange(enabled, {
        id: `123e4567-e89b-42d3-a456-${number}`,
        account: "101",
        at: now - index * 1000,
        raw: "opaque",
        signature: "a".repeat(86),
      });
    }
    insertChange(enabled, {
      id: "123e4567-e89b-42d3-a456-999999999999",
      account: "101",
      at: now - 3_600_001,
      raw: "old",
      signature: "a".repeat(86),
    });
    const raw = new TextEncoder().encode(
      fitEnvelope(() => ({
        schema: 1,
        readAt: new Date(),
        everySeconds: 60,
        views: [{ readers: ["101"], snapshot: { ...snapshot, readAt: new Date() } }],
      })),
    );
    const signed = signBody(PUSH_KEY, new Date(), raw);
    const request = () =>
      new Request("https://status.example.invalid/snapshot", {
        method: "PUT",
        headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
        body: raw,
      });
    assert.equal((await disabled.fetch(request())).status, 204);
    const response = await enabled.fetch(request());
    assert.equal(response.status, 200);
    const answer = (await response.json()) as {
      readonly changes: readonly { readonly id: string }[];
    };
    assert.equal(answer.changes.length, 20);
    assert.equal(answer.changes[0]?.id, "123e4567-e89b-42d3-a456-000000000022");
    assert.equal(answer.changes[19]?.id, "123e4567-e89b-42d3-a456-000000000003");
    await enabled.alarm();
    assert.equal(changeCount(enabled), 23);
    const oldOnly = storeWith({ HAIL_WEBSITE_CHANGES: "on" });
    insertChange(oldOnly, {
      id: "123e4567-e89b-42d3-a456-999999999998",
      account: "101",
      at: Date.now() - 30 * 86_400_000 - 1,
      raw: "old",
      signature: "a".repeat(86),
    });
    await oldOnly.alarm();
    assert.equal(changeCount(oldOnly), 0);
  });

  it("returns waiting changes only after an accepted report and falls back when reading fails", async () => {
    const change = {
      id: "123e4567-e89b-42d3-a456-426614174000",
      raw: "opaque",
      signature: "a".repeat(86),
    };
    const send = async (app: ReturnType<typeof setup>) => {
      const raw = new TextEncoder().encode(envelope(NOW));
      const signed = signBody(PUSH_KEY, NOW, raw);
      return app.site({
        method: "PUT",
        path: "/snapshot",
        headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
        body: raw,
      });
    };
    const accepted = await send(setup({ waiting: () => Promise.resolve([change]) }));
    assert.equal(accepted.status, 200);
    assert.deepEqual(JSON.parse(String(accepted.body)), { schema: 1, changes: [change] });
    const failed = setup({ failingWaiting: true });
    assert.equal((await send(failed)).status, 204);
    assert.ok(failed.logs.includes("site.changes.unread"));
    const conflict = setup({ waiting: () => Promise.resolve([change]) });
    const older = new TextEncoder().encode(envelope(new Date(NOW.getTime() - 1000)));
    const fresh = new TextEncoder().encode(envelope(NOW));
    const headersFor = (body: Uint8Array) => signBody(PUSH_KEY, NOW, body);
    const freshSigned = headersFor(fresh);
    await conflict.site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": freshSigned.time, "x-hail-signature": freshSigned.signature },
      body: fresh,
    });
    const oldSigned = headersFor(older);
    const refused = await conflict.site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": oldSigned.time, "x-hail-signature": oldSigned.signature },
      body: older,
    });
    assert.equal(refused.status, 409);
  });

  it("hands a change out until Hail has it, and keeps the end that Hail names", async () => {
    const store = storeWith({ HAIL_WEBSITE_CHANGES: "on" });
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const change = { id, raw: "opaque", signature: "a".repeat(86) };
    insertChange(store, { ...change, account: "101", at: Date.now() });
    const facts = {
      ...{ revision: 1, state: "on" as const, people: [], settings: [] },
      ...{ agents: [], max: {}, loosen: [] },
    };
    let turn = 0;
    const report = async (state: "received" | "applied" | "refused" | null) => {
      const at = new Date(Date.now() - 60_000 + ++turn);
      const reason = state === "refused" ? ("no-rights" as const) : null;
      const results = state === null ? [] : [{ id, state, reason, at }];
      const raw = new TextEncoder().encode(envelope(at, "101", snapshot, { ...facts, results }));
      const signed = signBody(PUSH_KEY, new Date(), raw);
      const response = await store.fetch(
        new Request("https://status.example.invalid/snapshot", {
          method: "PUT",
          headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
          body: raw,
        }),
      );
      assert.equal(response.status, 200);
      const { changes } = (await response.json()) as { readonly changes: unknown };
      return [changes, storedChangeState(store, id)];
    };
    assert.deepEqual(await report(null), [[change], "waiting"]);
    assert.deepEqual(await report(null), [[change], "waiting"], "an answer can get lost");
    assert.deepEqual(await report("received"), [[], "received"]);
    assert.deepEqual(await report("refused"), [[], "refused"]);
    assert.deepEqual(await report("received"), [[], "refused"]);
    assert.deepEqual(await report("applied"), [[], "refused"]);
  });

  it("hears outcomes before waiting and logs a failed outcome write", async () => {
    const events: string[] = [];
    const accepted = setup({ events, waiting: () => Promise.resolve([]) });
    const raw = new TextEncoder().encode(envelope(NOW));
    const signed = signBody(PUSH_KEY, NOW, raw);
    await accepted.site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
      body: raw,
    });
    assert.deepEqual(events, ["heard", "waiting"]);
    const failed = setup({ failingHeard: true });
    const result = await failed.site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
      body: raw,
    });
    assert.equal(result.status, 200);
    assert.ok(failed.logs.includes("site.changes.unnoted"));
  });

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
    // Only looking at the way back must not use it up.
    const looked = { cookie, query: `code=one&state=${state}` };
    const head = await app.site({ method: "HEAD", path: "/callback", headers: looked });
    assert.equal(head.status, 405);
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

  it("keeps the change facts out of status, health and AI text", async () => {
    const marker = "DO_NOT_SHOW_FACTS_731";
    const facts: NonNullable<Envelope["changes"]> = {
      revision: 2,
      state: "on",
      people: [],
      settings: [
        {
          repo: null,
          path: "build.order.top",
          value: marker,
          source: "file",
          by: null,
          at: null,
          until: null,
          covers: false,
          beaten: false,
        },
      ],
      agents: [],
      max: {},
      loosen: [],
      results: [],
    };
    const app = setup();
    const raw = new TextEncoder().encode(envelope(NOW, "101", snapshot, facts));
    const signed = signBody(PUSH_KEY, NOW, raw);
    await app.site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
      body: raw,
    });
    const cookie = await sessionCookie(app.site);
    for (const path of ["/", "/health", "/copy"]) {
      const page = await app.site({ method: "GET", path, headers: { cookie } });
      assert.equal(page.status, 200, path);
      assert.doesNotMatch(String(page.body), new RegExp(marker), path);
    }
  });

  it("serves item pages from the reader's view and makes invalid, hidden and absent items identical 404s", async () => {
    const app = setup();
    const issue = {
      ...entry,
      kind: "issue" as const,
      number: 12,
      state: "split" as const,
      pullRequest: 8,
    };
    const pr = {
      ...entry,
      number: 8,
      state: "working" as const,
      runs: Array.from({ length: 10 }, (_, index) => ({
        job: "resolve" as const,
        model: "safe-model",
        effort: "high",
        startedAt: new Date(NOW.getTime() - index * 1000),
        endedAt: null,
        ended: "running" as const,
        tokens: 5,
        costUsd: null,
      })),
      usage: { runs: 14, tokens: 900, costUsd: 1.25, unpriced: 2 },
    };
    const view = {
      ...snapshot,
      issues: { total: 1, shown: 1, counts: {}, entries: [issue] },
      pullRequests: { total: 1, shown: 1, counts: {}, entries: [pr] },
    };
    const raw = new TextEncoder().encode(envelope(NOW, "101", view));
    const signed = signBody(PUSH_KEY, NOW, raw);
    await app.site({
      method: "PUT",
      path: "/snapshot",
      headers: { "x-hail-time": signed.time, "x-hail-signature": signed.signature },
      body: raw,
    });
    const cookie = await sessionCookie(app.site);
    const get = (query: string, method = "GET") =>
      app.site({ method, path: "/item", headers: { cookie, query } });
    const detail = await get("repo=octo-org%2Fwidgets&kind=pull-request&number=8");
    assert.equal(detail.status, 200);
    assert.match(String(detail.body), /Pull request octo-org\/widgets#8/u);
    assert.match(String(detail.body), /safe-model/u);
    assert.match(String(detail.body), /merge conflict/u);
    assert.match(String(detail.body), /The newest 10 of 14\./u);
    assert.match(String(detail.body), /at least \$1\.25; the cost of 2 runs is not known/u);
    assert.match(String(detail.body), /data-label="Work"/u);
    assert.match(String(detail.body), /Built for.*issue #12/su);
    assert.match(
      String((await get("repo=octo-org%2Fwidgets&kind=issue&number=12")).body),
      /Pull request<\/dt>\s*<dd><a [^>]*>#8/u,
    );
    const misses = await Promise.all([
      get("repo=octo-org%2Fwidgets&kind=issue&number=99"),
      get("repo=octo-org%2Fwidgets&kind=issue&number=0"),
      get("repo=octo-org%2Fwidgets&kind=issue&number=-1"),
      get("repo=octo-org%2Fwidgets&kind=issue&number=1e3"),
      get("repo=octo-org%2Fwidgets&kind=issue&number=12abc"),
      get("repo=octo-org%2Fwidgets&kind=issue&number=12&number=12"),
      get("repo=hostile%3Cscript%3E&kind=issue&number=12"),
    ]);
    assert.ok(misses.every((answer) => answer.status === 404));
    assert.ok(misses.every((answer) => answer.body === misses[0]?.body));
    assert.equal((await get("repo=octo-org%2Fwidgets&kind=issue&number=12", "HEAD")).status, 200);
    assert.equal((await get("repo=octo-org%2Fwidgets&kind=issue&number=12", "POST")).status, 405);
    assert.match(
      String((await app.site({ method: "GET", path: "/item", headers: {} })).body),
      /Sign in with GitHub/u,
    );
    app.setNow(new Date(NOW.getTime() + 61 * 60_000));
    const stale = await get("repo=octo-org%2Fwidgets&kind=pull-request&number=8");
    assert.match(String(stale.body), /How things stand now is not known/u);
    assert.doesNotMatch(String(stale.body), /What was run|safe-model/u);
  });

  it("serves the same item route from the direct reader", async () => {
    const direct = setup({
      directRead: {
        schema: 1,
        readAt: NOW,
        everySeconds: 60,
        views: [{ readers: ["101"], snapshot }],
      },
    });
    const cookie = await sessionCookie(direct.site);
    const result = await direct.site({
      method: "GET",
      path: "/item",
      headers: { cookie, query: "repo=octo-org%2Fwidgets&kind=pull-request&number=7" },
    });
    assert.equal(result.status, 200);
    assert.match(String(result.body), /Pull request octo-org\/widgets#7/u);
  });

  it("serves copy text only with a session and returns 404 for an entry outside the view", async () => {
    const direct = setup({
      directRead: {
        schema: 1,
        readAt: NOW,
        everySeconds: 60,
        views: [{ readers: ["101"], snapshot }],
      },
    });
    assert.match(
      String((await direct.site({ method: "GET", path: "/copy", headers: {} })).body),
      /Sign in with GitHub/u,
    );
    const cookie = await sessionCookie(direct.site);
    const copied = await direct.site({ method: "GET", path: "/copy", headers: { cookie } });
    assert.equal(copied.status, 200);
    assert.match(String(copied.body), /<textarea readonly[^>]*>Hail status, read /u);
    assert.match(String(copied.body), /paste it into any AI/u);
    const item = await direct.site({
      method: "GET",
      path: "/copy",
      headers: { cookie, query: "repo=elsewhere/widgets&kind=issue&number=7" },
    });
    assert.equal(item.status, 404);
  });

  it("serves health from stored and direct reports with session, HEAD and method checks", async () => {
    const healthView: StatusSnapshot = {
      ...snapshot,
      worker: { state: "running", lastSign: NOW },
      health: { pauses: [], mergingStopped: true, oldestDue: null },
    };
    const app = setup();
    const raw = new TextEncoder().encode(envelope(NOW, "101", healthView));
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
    const cookie = await sessionCookie(app.site);
    const request = (site: ReturnType<typeof createSite>, method = "GET", session = cookie) =>
      site({ method, path: "/health", headers: session === "" ? {} : { cookie: session } });
    assert.match(String((await request(app.site)).body), /Merging is stopped by a person/u);
    assert.match(String((await request(app.site, "GET", "")).body), /Sign in with GitHub/u);
    assert.equal((await request(app.site, "HEAD")).status, 200);
    assert.equal((await request(app.site, "POST")).status, 405);
    const direct = setup({
      directRead: {
        schema: 1,
        readAt: NOW,
        everySeconds: 60,
        views: [{ readers: ["101"], snapshot: healthView }],
      },
    });
    const directCookie = await sessionCookie(direct.site);
    assert.match(
      String((await request(direct.site, "GET", directCookie)).body),
      /hail kill-switch off/u,
    );
  });

  it("escapes repository and model text on a detail page", () => {
    const hostile = `"><script>bad()</script>`;
    const item = {
      ...entry,
      repository: hostile,
      usage: { runs: 1, tokens: 0, costUsd: null, unpriced: 1 },
      runs: [
        {
          job: "review" as const,
          model: hostile,
          effort: null,
          startedAt: NOW,
          endedAt: NOW,
          ended: "unknown" as const,
          tokens: null,
          costUsd: null,
        },
      ],
    };
    const view = {
      ...snapshot,
      pullRequests: { total: 1, shown: 1, counts: {}, entries: [item] },
    };
    const result = itemPage(view, item, { now: NOW });
    assert.doesNotMatch(result, /<script|<img|onerror=/u);
    assert.match(result, /&lt;script&gt;bad\(\)&lt;\/script&gt;/u);
    assert.match(result, /not on record/u);
    assert.match(result, /Model/iu);
  });

  it("lists what happened in plain words, and nothing when nothing is known", () => {
    const item = {
      ...entry,
      path: [{ step: "built" as const, at: NOW }],
    };
    const view = { ...snapshot, pullRequests: { total: 1, shown: 1, counts: {}, entries: [item] } };
    const shown = itemPage(view, item, { now: NOW });
    assert.match(shown, /What happened/u);
    assert.match(shown, /The change was built, <time/u);
    assert.doesNotMatch(shown, /<script/u);
    const absent = itemPage(view, { ...item, path: [] }, { now: NOW });
    assert.doesNotMatch(absent, /What happened/u);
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

  describe("the mail when reports stop", () => {
    const DAY = 24 * 60 * 60_000;
    type Mail = { from: string; to: string; subject: string; text: string };

    function site(options: { mail?: boolean } = {}) {
      const values = new Map<string, unknown>();
      const w = { sent: [] as Mail[], alarmAt: 0, onSend: (): Promise<void> => Promise.resolve() };
      const state = {
        storage: {
          get: <T>(key: string) => Promise.resolve(values.get(key) as T | undefined),
          put: <T>(key: string, value: T) => Promise.resolve(void values.set(key, value)),
          delete: (key: string) => Promise.resolve(values.delete(key)),
          transaction: async <T>(work: () => Promise<T>) => await work(),
          setAlarm: (at: number) => Promise.resolve(void (w.alarmAt = at)),
          sql: { exec: () => ({ toArray: () => [] }) },
        },
      } as unknown as CloudflareDurableObjectState;
      const env = {
        HAIL_WEBSITE_PUSH_SECRET: PUSH_KEY,
        ...(options.mail === false
          ? {}
          : {
              HAIL_ALERT_MAIL: {
                send: async (message: Mail) => {
                  await w.onSend();
                  w.sent.push(message);
                },
              },
            }),
        HAIL_WEBSITE_ALERT_FROM: "hail@example.com",
        HAIL_WEBSITE_ALERT_TO: "operator@example.com",
      } as unknown as CloudflareEnv;
      const store = new HailSiteStore(state, env);
      const report = async (signature?: string): Promise<number> => {
        const at = new Date();
        const raw = new TextEncoder().encode(
          fitEnvelope(() => ({
            schema: 1,
            readAt: at,
            everySeconds: 60,
            views: [{ readers: ["101"], snapshot: { ...snapshot, readAt: at } }],
          })),
        );
        const signed = signBody(PUSH_KEY, at, raw);
        const answer = await store.fetch(
          new Request("https://status.example.invalid/snapshot", {
            method: "PUT",
            headers: {
              "x-hail-time": signed.time,
              "x-hail-signature": signature ?? signed.signature,
            },
            body: raw,
          }),
        );
        return answer.status;
      };
      return { w, values, store, report };
    }

    it("writes at the alarm, once a day, and once when a report comes", async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
      const { w, values, store, report } = site();
      assert.equal(await report(), 204);
      assert.equal(w.alarmAt, NOW.getTime() + 15 * 60_000);
      t.mock.timers.setTime(w.alarmAt);
      await store.alarm();
      assert.equal(w.sent.length, 1);
      assert.match(w.sent[0]?.text ?? "", /no report since 2031-03-04 12:00 UTC/u);
      assert.doesNotMatch(w.sent[0]?.text ?? "", /octo-org|status\.example|operator@/u);
      // The report goes after a day, and the mails go on.
      for (let day = 1; day <= 9; day++) {
        t.mock.timers.setTime(NOW.getTime() + 15 * 60_000 + day * DAY);
        await store.alarm();
      }
      assert.equal(values.has("report"), false);
      assert.equal(w.sent.length, 7);
      assert.match(w.sent[6]?.text ?? "", /last mail/u);
      // A refused report ends nothing.
      assert.equal(await report("bad"), 401);
      await store.alarm();
      assert.equal(w.sent.length, 7);
      assert.equal(await report(), 204);
      assert.equal(w.sent.length, 7, "the answer to a report waits for no mail");
      assert.equal(w.alarmAt, Date.now() + 60_000);
      t.mock.timers.setTime(w.alarmAt);
      await store.alarm();
      await store.alarm();
      assert.equal(w.sent.length, 8);
      assert.match(w.sent[7]?.text ?? "", /after 9 days, 15 minutes of silence/u);
    });

    it("tries a failed mail again after ten minutes and logs only its code", async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
      const log = t.mock.method(console, "log", () => undefined);
      const { w, store, report } = site();
      await report();
      t.mock.timers.setTime(w.alarmAt);
      w.onSend = () =>
        Promise.reject(
          Object.assign(new Error("to operator@example.com"), { code: "E_RATE_LIMIT_EXCEEDED" }),
        );
      await store.alarm();
      assert.equal(w.alarmAt, Date.now() + 10 * 60_000);
      const lines = log.mock.calls.map((call) => String(call.arguments[0])).join("\n");
      assert.match(lines, /site\.alert\.failed.*E_RATE_LIMIT_EXCEEDED/u);
      assert.doesNotMatch(lines, /operator@/u);
      w.onSend = () => Promise.resolve();
      t.mock.timers.setTime(w.alarmAt);
      await store.alarm();
      assert.equal(w.sent.length, 1);
    });

    it("forgets a failed mail when a report comes before the next try", async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
      const { w, store, report } = site();
      await report();
      t.mock.timers.setTime(w.alarmAt);
      w.onSend = () => Promise.reject(new Error("down"));
      await store.alarm();
      w.onSend = () => Promise.resolve();
      await report();
      assert.equal(w.alarmAt, Date.now() + 15 * 60_000);
      t.mock.timers.setTime(Date.now() + 10 * 60_000);
      await store.alarm();
      assert.equal(w.sent.length, 0);
    });

    it("keeps a report that arrives while the mail is on its way", async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
      const { w, store, report } = site();
      await report();
      t.mock.timers.setTime(w.alarmAt);
      w.onSend = async () => {
        w.onSend = () => Promise.resolve();
        assert.equal(await report(), 204);
      };
      await store.alarm();
      t.mock.timers.setTime(w.alarmAt);
      await store.alarm();
      assert.deepEqual(
        w.sent.map((mail) => mail.subject),
        ["Hail has stopped reporting", "Hail is reporting again"],
      );
      assert.ok(w.alarmAt > Date.now() + 10 * 60_000);
    });

    it("is not woken for a mail that nobody can send", async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
      const { w, store, report } = site({ mail: false });
      await report();
      assert.equal(w.alarmAt, NOW.getTime() + DAY);
      t.mock.timers.setTime(NOW.getTime() + 60 * 60_000);
      await store.alarm();
      assert.equal(w.alarmAt, NOW.getTime() + DAY);
      assert.equal(w.sent.length, 0);
    });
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
    let pathname = "";
    const stub = {
      fetch: (request: Request) => {
        passed = true;
        pathname = new URL(request.url).pathname;
        return Promise.resolve(new Response("ok"));
      },
    };
    const result = await worker.fetch(new Request("https://status.example.invalid/"), {
      HAIL_SITE: { idFromName: () => ({}), get: () => stub },
    });
    assert.equal(await result.text(), "ok");
    assert.equal(passed, true);
    await worker.fetch(
      new Request(
        "https://status.example.invalid/item?repo=octo-org%2Fwidgets&kind=issue&number=12",
      ),
      {
        HAIL_SITE: { idFromName: () => ({}), get: () => stub },
      },
    );
    assert.equal(pathname, "/item");
    assert.equal(typeof HailSiteStore, "function");
  });
});
