import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
import type { TestContext } from "node:test";

import type { SnapshotEntry, StatusSnapshot } from "../../src/core/statusSnapshot.js";
import type { SiteOrder } from "../../src/web/changeMessage.js";
import { html } from "../../src/util/html.js";
import { readMessage } from "../../src/web/changeMessage.js";
import { itemPage } from "../../src/web/itemPage.js";
import { SETTING_MAX_BYTES, settingRoute } from "../../src/web/settingRoutes.js";
import type { KeepResult, KeptChange, SettingCall } from "../../src/web/settingRoutes.js";
import type { KeptRow } from "../../src/web/changeHistory.js";
import { signBody } from "../../src/web/signature.js";
import { fitEnvelope } from "../../src/web/wire.js";
import type { SiteFacts } from "../../src/web/wire.js";
import { changeCount, insertChange, storeWith, storedChange } from "./support/sqliteSiteStore.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const ORIGIN = "https://status.example.invalid";
const WIDGETS = "octo-org/widgets";
const KEY_BYTES = Buffer.alloc(32, 1);
const KEY = `ed25519-private:${KEY_BYTES.toString("base64url")}`;
const PUBLIC = createPublicKey(
  createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), KEY_BYTES]),
    ...{ format: "der", type: "pkcs8" },
  }),
)
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("base64url");
const read = (raw: string, signature: string) =>
  readMessage([`ed25519-public:${PUBLIC}`], raw, signature, { sites: [ORIGIN], now: NOW });

const fact = (path: string, value: unknown, repo: string | null = null) => ({
  ...{ repo, path, value, source: "file" as const, by: null, at: null, until: null },
  ...{ covers: false, beaten: false },
});
const FACTS: SiteFacts = {
  ...{ revision: 12, state: "on", agents: [], max: {}, loosen: [], results: [] },
  people: [{ account: "101", repositories: [WIDGETS] }],
  settings: [
    fact("build.attempts", 2),
    fact("build.attempts", 1, "octo-org/secret"),
    fact("build.order.priorities", []),
  ],
};
const FORM = { path: "build.attempts", repo: WIDGETS, value: "1", until: "" };
const FORM_TYPE = "application/x-www-form-urlencoded";
const EMPTY_LIST = { total: 0, shown: 0, counts: {}, entries: [] } as const;
const SNAPSHOT: StatusSnapshot = {
  schema: 1,
  readAt: NOW,
  everySeconds: 60,
  worker: { state: "running", lastSign: NOW },
  pullRequests: EMPTY_LIST,
  issues: EMPTY_LIST,
  health: null,
};
const draftOf = (body = ""): string =>
  /name="draft" value="([^"]+)"/u.exec(body)?.[1] ?? assert.fail("no draft");
const snapshotWith = (order: SiteOrder | null = null): StatusSnapshot => {
  const entry: SnapshotEntry = {
    repository: WIDGETS,
    number: 12,
    place: null,
    order,
    state: "queued",
    who: "nobody",
    cause: "",
    code: null,
    assumed: false,
    since: NOW,
    next: null,
    doingSince: null,
    reviews: [],
    command: null,
    kind: "issue",
    shadow: null,
    waitsFor: null,
    pullRequest: null,
    parent: null,
    part: null,
    parts: [],
    runs: [],
    usage: { runs: 0, tokens: 0, costUsd: null, unpriced: 0 },
  };
  return { ...SNAPSHOT, issues: { total: 1, shown: 1, counts: { queued: 1 }, entries: [entry] } };
};

describe("the addresses for changing settings", () => {
  let kept: KeptChange[];
  let answer: KeepResult;
  let rows: KeptRow[];
  beforeEach(() => {
    kept = [];
    answer = "kept";
    rows = [];
  });
  const call = (path: string, more: Partial<SettingCall> = {}) =>
    settingRoute(
      {
        ...{ origin: ORIGIN, secret: "an invented secret", key: KEY, log: () => undefined },
        keep: (change) => {
          // As every store does it: one id is kept once.
          if (answer === "kept" && kept.every(({ id }) => id !== change.id)) kept.push(change);
          return Promise.resolve(answer);
        },
        history: () => Promise.resolve(rows),
      },
      {
        ...{ path, query: new URLSearchParams(), headers: {}, body: undefined, now: NOW },
        session: { account: "101", cookie: "101.a-session" },
        ...{ facts: FACTS, snapshot: SNAPSHOT, stale: false, footer: html`` },
        ...more,
      },
    );
  const post = (
    path: string,
    fields: Readonly<Record<string, string>>,
    more: Partial<SettingCall> = {},
  ) =>
    call(path, {
      headers: { origin: ORIGIN, "content-type": FORM_TYPE },
      body: Buffer.from(new URLSearchParams(fields).toString()),
      ...more,
    });

  it("send exactly what the person confirmed, once", async () => {
    const preview = await post("/settings/preview", FORM);
    assert.equal(preview.status, 200);
    assert.equal(kept.length, 0);
    const draft = draftOf(preview.body);
    for (let time = 0; time < 2; time += 1)
      assert.deepEqual(await post("/settings/confirm", { draft }), {
        ...{ status: 303, location: "/settings?sent=1" },
      });
    const [change, ...more] = kept;
    assert.ok(change !== undefined && more.length === 0);
    assert.equal(change.before, '[{"value":2,"until":null,"own":false}]');
    const message = read(change.raw, change.signature);
    assert.ok(message.ok);
    assert.deepEqual(message.message, {
      ...{ schema: 1, site: ORIGIN, id: change.id, account: "101", at: NOW.toISOString() },
      ...{ revision: 12, set: [{ repo: WIDGETS, path: FORM.path, value: 1, until: null }] },
    });
  });

  it("remember whether a value was set at this very place, for undo", async () => {
    const website = { ...fact(FORM.path, 2), source: "website" as const };
    for (const [settings, own] of [
      [[website], false],
      [[fact(FORM.path, 2, WIDGETS)], false],
      [[{ ...website, repo: WIDGETS }], true],
    ] as const) {
      const facts = { ...FACTS, settings };
      const draft = draftOf((await post("/settings/preview", FORM, { facts })).body);
      await post("/settings/confirm", { draft }, { facts });
      assert.equal(kept.at(-1)?.before, `[{"value":2,"until":null,"own":${String(own)}}]`);
    }
  });

  it("look like nothing to everybody else, and for repositories of others", async () => {
    const draft = draftOf((await post("/settings/preview", FORM)).body);
    const foreign = { query: new URLSearchParams({ repo: "octo-org/secret" }) };
    const path = new URLSearchParams({ path: FORM.path, repo: "octo-org/secret" });
    const stranger = { session: { account: "202", cookie: "202.a-session" } };
    const missing = [
      await call("/settings", stranger),
      await post("/settings/preview", FORM, stranger),
      await post("/settings/confirm", { draft }, stranger),
      await call("/settings", foreign),
      await call("/settings/change", { query: path }),
      await call("/settings/change", { query: new URLSearchParams({ path: "merge.mode" }) }),
      await post("/settings/preview", { ...FORM, repo: "octo-org/secret" }),
      await post("/settings/preview", { path: FORM.path, repo: "octo-org/secret", remove: "1" }),
      // It was theirs when they looked.
      await post(
        "/settings/confirm",
        { draft },
        { facts: { ...FACTS, people: [{ account: "101", repositories: [] }] } },
      ),
    ];
    assert.deepEqual(
      missing.map(({ status }) => status),
      missing.map(() => 404),
    );
    assert.doesNotMatch((await call("/settings")).body ?? "", /secret/u);
    assert.equal(kept.length, 0);
  });

  const PLACE = { repo: WIDGETS, kind: "issue", number: "12", seen: "automatic order" };
  /** Settings of the website do not count here, and orders do. */
  const refused: SiteFacts = { ...FACTS, state: "refused" };
  const NEXT = { kind: "next", position: null } as const;

  it("send a new place in line once it was confirmed, also while no settings are followed", async () => {
    const form = await call("/settings/place", {
      query: new URLSearchParams(PLACE),
      ...{ snapshot: snapshotWith(), facts: refused },
    });
    assert.match(form.body ?? "", /Nobody moved it.*name="seen" value="automatic order"/su);
    const choices = [
      [{ choice: "next" }, NEXT],
      [{ choice: "not-now" }, { kind: "not-now", position: null }],
      [
        { choice: "position", position: "1000" },
        { kind: "position", position: 1000 },
      ],
    ] as const;
    for (const [fields, to] of choices) {
      kept.length = 0;
      const more = { snapshot: snapshotWith(), facts: refused };
      const asked = await post("/settings/place", { ...PLACE, ...fields }, more);
      assert.equal(kept.length, 0);
      // The settings changed meanwhile. That is nothing to an order.
      const later = { ...more, facts: { ...refused, revision: 99 } };
      await post("/settings/confirm", { draft: draftOf(asked.body) }, later);
      const [change] = kept;
      assert.ok(change !== undefined);
      const message = read(change.raw, change.signature);
      assert.ok(message.ok && "order" in message.message);
      const order = { repo: WIDGETS, kind: "issue", number: 12, seen: null, to };
      assert.deepEqual(message.message.order, [order]);
    }
  });

  it("refuse a place that was moved meanwhile, that does not exist, or that it has already", async () => {
    const ask = (fields: Readonly<Record<string, string>>, order: SiteOrder | null = null) =>
      post(
        "/settings/place",
        { ...PLACE, choice: "next", ...fields },
        { snapshot: snapshotWith(order) },
      );
    assert.equal((await ask({}, NEXT)).status, 409);
    for (const position of ["", "0", "1001", "1.5"])
      assert.equal((await ask({ choice: "position", position })).status, 400);
    assert.equal((await ask({ choice: "" })).status, 400);
    const same = await ask({ seen: "next" }, NEXT);
    assert.match(same.body ?? "", /That is how it is already/u);
    assert.doesNotMatch(same.body ?? "", /Change it/u);
    const back = await ask({ seen: "next", choice: "automatic" }, NEXT);
    assert.match(back.body ?? "", /Now: next.*automatic order.*Change it/su);
  });

  it("show no place of what is not theirs, not in the report, or over", async () => {
    const [entry] = snapshotWith().issues.entries;
    assert.ok(entry !== undefined);
    const over = { ...snapshotWith().issues, entries: [{ ...entry, state: "done" as const }] };
    const theirs = { ...over, entries: [{ ...entry, repository: "octo-org/secret" }] };
    for (const [fields, snapshot] of [
      [{ number: "99" }, snapshotWith()],
      [{ kind: "pull-request" }, snapshotWith()],
      [{}, { ...snapshotWith(), issues: over }],
      [{ repo: "octo-org/secret" }, { ...snapshotWith(), issues: theirs }],
    ] as const) {
      const query = new URLSearchParams({ ...PLACE, ...fields });
      assert.equal((await call("/settings/place", { query, snapshot })).status, 404);
      const asked = { ...PLACE, choice: "next", ...fields };
      assert.equal((await post("/settings/place", asked, { snapshot })).status, 404);
    }
  });

  it("offer the way to the place only to who may change it", () => {
    const snapshot = snapshotWith();
    const [entry] = snapshot.issues.entries;
    assert.ok(entry !== undefined);
    const page = (mayChange: boolean): string => itemPage(snapshot, entry, { now: NOW, mayChange });
    assert.match(page(true), /href="\/settings\/place\?repo=/u);
    assert.doesNotMatch(page(false), /settings/u);
  });

  it("take an order back while it still counts, whatever the settings say", async () => {
    const order = { repo: WIDGETS, kind: "issue", number: 12, seen: null, to: NEXT };
    const id = "00000000-0000-4000-8000-000000000012";
    const raw = JSON.stringify({
      ...{ schema: 1, site: ORIGIN, id, account: "101", at: NOW.toISOString(), revision: 1 },
      order: [order],
    });
    const told = { state: "applied", reason: null, settledAt: NOW } as const;
    rows = [{ id, account: "101", at: NOW, raw, before: "[]", ...told }];
    const now = { snapshot: snapshotWith(NEXT), facts: refused };
    const history = await call("/settings/history", now);
    assert.match(history.body ?? "", /Issue octo-org\/widgets#12.*automatic order to next.*Undo/su);
    const undo = await post("/settings/undo", { id }, now);
    assert.match(undo.body ?? "", /Now: next.*automatic order.*Change it/su);
    const moved = { ...now, snapshot: snapshotWith({ kind: "not-now", position: null }) };
    assert.doesNotMatch((await call("/settings/history", moved)).body ?? "", /Undo/u);
    assert.equal((await post("/settings/undo", { id }, moved)).status, 409);
  });

  it("take a form only from this site, whole and small", async () => {
    const body = Buffer.from(new URLSearchParams(FORM).toString());
    for (const more of [
      { headers: { "content-type": FORM_TYPE } },
      { headers: { origin: "https://elsewhere.example.invalid", "content-type": FORM_TYPE } },
      { headers: { origin: ORIGIN, "content-type": "text/plain" } },
      { body: Buffer.concat([body, Buffer.alloc(SETTING_MAX_BYTES, "a")]) },
      { body: Buffer.from([0xff]) },
      { body: undefined },
    ])
      assert.equal((await post("/settings/preview", FORM, more)).status, 400);
    // A value that is wrong is told, with a way back.
    const wrong = await post("/settings/preview", { ...FORM, value: "many" });
    assert.equal(wrong.status, 400);
    assert.match(wrong.body ?? "", /whole number.*path=build\.attempts&amp;repo=/su);
    // More than Hail would read.
    const value = Array.from({ length: 20 }, () => '"'.repeat(200)).join("\n");
    const long = { path: "build.order.priorities", repo: "", value, until: "" };
    assert.match((await post("/settings/preview", long)).body ?? "", /too long/u);
  });

  it("know only a page of this session that is not older than ten minutes", async () => {
    const draft = draftOf((await post("/settings/preview", FORM)).body);
    const [body = "", until = "", mac = ""] = draft.split(".");
    const forged = Buffer.from(body, "base64url").toString().replace('"value":1', '"value":9');
    for (const [text, more] of [
      [`${Buffer.from(forged).toString("base64url")}.${until}.${mac}`, {}],
      [`${body}.${String(Number(until) + 60_000)}.${mac}`, {}],
      ["", {}],
      ["x".repeat(30_000), {}],
      [draft, { session: { account: "101", cookie: "101.another-session" } }],
      [draft, { now: new Date(NOW.getTime() + 10 * 60_000) }],
    ] as const)
      assert.equal((await post("/settings/confirm", { draft: text }, more)).status, 400);
    assert.equal(kept.length, 0);
  });

  it("send nothing over the change of somebody else, or while Hail cannot follow", async () => {
    const draft = draftOf((await post("/settings/preview", FORM)).body);
    for (const more of [
      { stale: true },
      { facts: { ...FACTS, state: "refused" as const } },
      { facts: { ...FACTS, state: "too-large" as const } },
      { facts: { ...FACTS, revision: 13 } },
    ]) {
      const reply = await post("/settings/confirm", { draft }, more);
      assert.equal(reply.status, 409);
    }
    assert.equal(kept.length, 0);
    // The list is still there to look at.
    assert.match((await call("/settings", { stale: true })).body ?? "", /has not reported/u);
  });

  it("say so when too many changes wait", async () => {
    for (const [result, words] of [
      ["full", /wait for Hail already/u],
      ["too-many", /in the last hour/u],
    ] as const) {
      answer = result;
      const draft = draftOf((await post("/settings/preview", FORM)).body);
      const reply = await post("/settings/confirm", { draft });
      assert.equal(reply.status, 429);
      assert.match(reply.body ?? "", words);
    }
  });

  it("undo a change through the same second page, also one of somebody else", async () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const own = {
      ...FACTS.settings[0],
      ...fact(FORM.path, 3, WIDGETS),
      source: "website" as const,
    };
    const facts = { ...FACTS, settings: [own] };
    const row = (repo: string): KeptRow => ({
      ...{ id, account: "202", at: NOW, state: "applied", reason: null, settledAt: NOW },
      raw: JSON.stringify({
        ...{ schema: 1, site: ORIGIN, id, account: "202", at: NOW.toISOString(), revision: 12 },
        set: [{ repo, path: FORM.path, value: 3, until: null }],
      }),
      before: '[{"value":2,"until":null,"own":false}]',
    });
    rows = [row(WIDGETS)];
    assert.match((await call("/settings/history", { facts })).body ?? "", /value="123e4567-/u);
    const page = await post("/settings/undo", { id }, { facts });
    assert.match(page.body ?? "", /what the settings file says/u);
    assert.equal(kept.length, 0);
    await post("/settings/confirm", { draft: draftOf(page.body) }, { facts });
    const message = read(kept[0]?.raw ?? "", kept[0]?.signature ?? "");
    assert.ok(message.ok);
    assert.equal(message.message.account, "101");
    const back = { repo: WIDGETS, path: FORM.path, remove: true, until: null };
    assert.deepEqual(message.message.set, [back]);
    // Somebody went back to the file meanwhile.
    assert.equal((await post("/settings/undo", { id })).status, 409);
    assert.equal((await post("/settings/undo", { id: "another" }, { facts })).status, 404);
    rows = [row("octo-org/secret")];
    assert.equal((await post("/settings/undo", { id }, { facts })).status, 404);
    assert.doesNotMatch((await call("/settings/history", { facts })).body ?? "", /secret|Undo/u);
  });
});

describe("changing a setting at the site with its store", () => {
  /** Signs an account in and hands in a report, all over the real addresses. */
  async function open(
    t: TestContext,
    env: Parameters<typeof storeWith>[0] = { HAIL_WEBSITE_CHANGES: "on" },
  ) {
    t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
    t.mock.method(globalThis, "fetch", (input: Request | URL | string) => {
      const target = input instanceof Request ? input.url : String(input);
      const token = target.endsWith("/access_token");
      return Promise.resolve(Response.json(token ? { access_token: "invented" } : { id: 101 }));
    });
    const store = storeWith(env);
    let cookie = "";
    const send = (method: string, path: string, headers = {}, body: string | null = null) =>
      store.fetch(
        new Request(`${ORIGIN}${path}`, { method, headers: { cookie, ...headers }, body }),
      );
    const signIn = await send("GET", "/sign-in");
    const state = new URL(signIn.headers.get("location") ?? "").searchParams.get("state") ?? "";
    cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
    const back = await send("GET", `/callback?state=${state}&code=invented`);
    cookie = /__Host-hail=[^;]+/u.exec(back.headers.get("set-cookie") ?? "")?.[0] ?? "";
    const report = fitEnvelope(() => ({
      ...{ schema: 1, readAt: NOW, everySeconds: 60, changes: FACTS },
      views: [{ readers: ["101"], snapshot: snapshotWith() }],
    }));
    const { time, signature } = signBody(
      "an invented push secret for local tests only",
      NOW,
      Buffer.from(report),
    );
    const taken = await send(
      "PUT",
      "/snapshot",
      { "x-hail-time": time, "x-hail-signature": signature },
      Buffer.from(report).toString(),
    );
    assert.ok(taken.ok);
    const post = (path: string, fields: Readonly<Record<string, string>>) =>
      send(
        "POST",
        path,
        { origin: ORIGIN, "content-type": FORM_TYPE },
        new URLSearchParams(fields).toString(),
      );
    const change = async (): Promise<Response> => {
      const preview = await post("/settings/preview", FORM);
      const draft = draftOf(await preview.text());
      const first = await post("/settings/confirm", { draft });
      // Pressed twice.
      assert.equal((await post("/settings/confirm", { draft })).status, first.status);
      return first;
    };
    return { store, send, change, signOut: () => (cookie = "") };
  }

  it("leads from the start page to a stored change that Hail can read", async (t) => {
    const { store, send, change, signOut } = await open(t);
    assert.match(await (await send("GET", "/")).text(), /href="\/settings"/u);
    assert.match(await (await send("GET", "/settings")).text(), /href="\/settings\/change\?path=/u);
    assert.match(await (await send("GET", "/settings/history")).text(), /Earlier changes/u);
    assert.equal((await send("POST", "/settings")).status, 405);
    assert.equal((await send("DELETE", "/settings/place")).status, 405);
    const place = new URLSearchParams({ repo: WIDGETS, kind: "issue", number: "12" });
    const form = await send("GET", `/settings/place?${place.toString()}`);
    assert.equal(form.status, 200);
    assert.match(await form.text(), /<form method="post"/u);
    const large = "a".repeat(SETTING_MAX_BYTES + 1);
    assert.equal((await send("POST", "/settings/preview", {}, large)).status, 413);
    const sent = await change();
    assert.deepEqual([sent.status, sent.headers.get("location")], [303, "/settings?sent=1"]);
    const row = storedChange(store) ?? assert.fail();
    assert.equal(row.account, "101");
    assert.ok(read(row.raw, row.signature).ok);
    assert.match(await (await send("GET", "/settings/history")).text(), /It waits for Hail/u);
    signOut();
    assert.match(await (await send("GET", "/settings")).text(), /Sign in with GitHub/u);
  });

  it("takes at most 20 changes of one account in an hour, and 50 in all", async (t) => {
    const { store, change } = await open(t);
    const add = (from: number, to: number, account: string, at = NOW.getTime()): void => {
      for (let n = from; n < to; n += 1) {
        const id = `123e4567-e89b-42d3-a456-${String(n).padStart(12, "0")}`;
        insertChange(store, { id, account, at, raw: "invented", signature: "a".repeat(86) });
      }
    };
    add(100, 200, "101", NOW.getTime() - 60 * 60_000);
    add(0, 19, "101");
    assert.equal((await change()).status, 303);
    assert.match(await (await change()).text(), /in the last hour/u);
    add(20, 50, "202");
    assert.match(await (await change()).text(), /wait for Hail already/u);
    assert.equal(changeCount(store), 150);
  });

  it("has no such addresses without the switch or without a key", async (t) => {
    for (const env of [
      { HAIL_WEBSITE_CHANGES: "off" },
      { HAIL_WEBSITE_CHANGES: "on", HAIL_WEBSITE_CHANGE_KEY: "not-a-key" },
    ]) {
      const { send } = await open(t, env);
      assert.doesNotMatch(await (await send("GET", "/")).text(), /settings/u);
      assert.equal((await send("GET", "/settings")).status, 404);
      t.mock.reset();
    }
  });
});
