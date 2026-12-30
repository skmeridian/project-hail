import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { describe, it } from "node:test";

import {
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
  returnAddresses,
} from "../../src/web/appSignin.js";
import type { AppRequest, UseOnce } from "../../src/web/appSignin.js";

const NOW = new Date("2031-03-04T12:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const KEY = "invented-signing-key-for-these-tests-1";
const OTHER_KEY = "invented-signing-key-for-these-tests-2";
const ORIGIN = "https://status.example.invalid";
const RETURN = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "invented-verifier-".repeat(3);
const ALLOWED = returnAddresses() ?? new Set<string>();
const WHERE = { origin: ORIGIN, now: NOW, allowed: ALLOWED };
const hash = (text: string): string => createHash("sha256").update(text).digest("base64url");
const later = (ms: number): Date => new Date(NOW.getTime() + ms);

type Method = "none" | "client_secret_post" | "client_secret_basic";
function register(method: Method = "none", key = KEY) {
  const body = { redirect_uris: [RETURN], token_endpoint_auth_method: method, client_name: "x" };
  const reply = registerApp(key, body, WHERE).body;
  const { client_id: id, client_secret: secret } = reply as Record<string, string | undefined>;
  assert.ok(id !== undefined);
  return { id, secret: secret ?? "" };
}
const requestOf = (clientId: string): AppRequest => ({
  ...{ clientId, returnTo: RETURN, challenge: hash(VERIFIER), state: "a b" },
});
/** Signs what the site itself would never sign. */
function forged(purpose: string, payload: unknown, key = KEY): string {
  const text = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${text}.${createHmac("sha256", key).update(`${purpose}\n${text}`).digest("base64url")}`;
}
const payloadOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
/** Notes ids as the site does. `asked` counts how often it was asked. */
function notes(now: () => Date = () => NOW) {
  const used = new Map<string, number>();
  const asked: number[] = [];
  const useOnce: UseOnce = (id, until) => {
    asked.push(until);
    const before = used.get(id);
    if (before === undefined) used.set(id, now().getTime());
    return Promise.resolve({
      first: before === undefined,
      usedAt: before ?? now().getTime(),
    });
  };
  return { useOnce, asked };
}
const formFor = (code: string, id: string, patch: Record<string, string> = {}) =>
  new URLSearchParams({
    ...{ grant_type: "authorization_code", code, redirect_uri: RETURN },
    ...{ code_verifier: VERIFIER, client_id: id, ...patch },
  });

describe("the sign-in of a chat app", () => {
  for (const method of ["none", "client_secret_post", "client_secret_basic"] as const) {
    it(`goes all the way and is renewed (${method})`, async () => {
      const { id, secret } = register(method);
      const query = new URLSearchParams({
        ...{ client_id: id, redirect_uri: RETURN, response_type: "code", state: "a b" },
        ...{ code_challenge: hash(VERIFIER), code_challenge_method: "S256" },
        ...{ resource: `${ORIGIN}/mcp`, scope: "anything" },
      });
      const read = readAuthorize(KEY, query, WHERE);
      assert.ok(read.kind === "request");
      const who = { account: "1001", browser: "cookie" };
      const consent = consentToken(KEY, read.request, who, NOW);
      const agreed = readConsent(KEY, consent, who, later(9 * MINUTE));
      assert.deepEqual(agreed, requestOf(id));
      const code = issueCode(KEY, agreed, "1001", NOW);
      const back = new URL(answerUrl(agreed, ORIGIN, { code }));
      assert.equal(`${back.origin}${back.pathname}`, RETURN);
      assert.deepEqual(Object.fromEntries(back.searchParams), { code, state: "a b", iss: ORIGIN });

      const { useOnce } = notes();
      const send = (form: URLSearchParams) => {
        if (method === "client_secret_post") form.set("client_secret", secret);
        if (method !== "client_secret_basic") return exchange(KEY, { form }, { now: NOW, useOnce });
        form.delete("client_id");
        const pair = `${encodeURIComponent(id)}:${encodeURIComponent(secret)}`;
        const authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
        return exchange(KEY, { form, authorization }, { now: NOW, useOnce });
      };
      const { status, body } = await send(formFor(code, id));
      assert.equal(status, 200);
      const { access_token: access, refresh_token: refresh, ...rest } = body;
      assert.deepEqual(rest, { token_type: "Bearer", expires_in: 604_800 });
      assert.equal(readAccess(KEY, `Bearer ${String(access)}`, later(7 * DAY - 1)), "1001");
      assert.equal(readAccess(KEY, `Bearer ${String(access)}`, later(7 * DAY)), null);
      const again = { grant_type: "refresh_token", refresh_token: String(refresh), client_id: id };
      const renewed = await send(new URLSearchParams(again));
      assert.equal(renewed.status, 200);
      assert.notEqual(renewed.body["refresh_token"], refresh);
    });
  }

  it("goes back only to addresses that belong to one app, and to those an operator lists exactly", () => {
    const gemini = "https://oauth-redirect.googleusercontent.com/r/invented_1";
    const chat = "https://chatgpt.com/connector/oauth/a_b-9";
    const shared = [gemini, chat, "https://oauth-redirect.googleusercontent.com/a/other"];
    const others = [
      `${RETURN}/`,
      `${RETURN}?x=1`,
      "https://example.invalid/",
      "https://CLAUDE.ai/",
    ];
    for (const address of [...shared, ...others])
      assert.equal(ALLOWED.has(address), false, address);
    assert.deepEqual(
      [...ALLOWED],
      [
        RETURN,
        "https://claude.com/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect",
      ],
    );
    const listed = returnAddresses(` ${gemini},\n${chat} `);
    assert.deepEqual(
      shared.map((address) => listed?.has(address)),
      [true, true, false],
    );
    assert.equal(listed?.has(RETURN), true);
    for (const bad of [
      ...["http://claude.ai/x", `${RETURN}?`, `${RETURN}#x`, "https://claude.ai:444/x"],
      ...["https://u@claude.ai/x", "https://CLAUDE.ai/x", "javascript:1", "*"],
      ...["https://example.invalid", `https://example.invalid/${"x".repeat(300)}`],
    ])
      assert.equal(returnAddresses(`${gemini},${bad}`), null, bad);
    assert.deepEqual([...shared, ...others, RETURN, 7, null].filter(listable), shared);
  });

  it("asks the list again at the consent, for an address that was taken off it since", () => {
    const gemini = "https://oauth-redirect.googleusercontent.com/r/invented_1";
    const allowed = returnAddresses(gemini) ?? new Set<string>();
    const { body } = registerApp(KEY, { redirect_uris: [gemini] }, { now: NOW, allowed });
    const query = new URLSearchParams({
      ...{ client_id: String(body["client_id"]), redirect_uri: gemini, response_type: "code" },
      ...{ code_challenge: hash(VERIFIER), code_challenge_method: "S256" },
    });
    assert.equal(readAuthorize(KEY, query, { origin: ORIGIN, allowed }).kind, "request");
    assert.equal(readAuthorize(KEY, query, WHERE).kind, "refused");
  });

  it("registers an app, ignores what else it says, and says no in the words of the standard", () => {
    const body = { redirect_uris: [RETURN], scope: "x", application_type: "web", client_name: "x" };
    const reply = registerApp(KEY, body, WHERE);
    assert.equal(reply.status, 201);
    assert.deepEqual(reply.body["redirect_uris"], [RETURN]);
    assert.equal(reply.body["client_id_issued_at"], NOW.getTime() / 1000);
    assert.equal(reply.body["token_endpoint_auth_method"], "client_secret_basic");
    assert.equal("client_name" in reply.body, false);
    const errorOf = (given: unknown) => registerApp(KEY, given, WHERE).body["error"];
    for (const redirect_uris of [undefined, RETURN, [], [RETURN, "https://example.invalid/"]])
      assert.equal(errorOf({ redirect_uris }), "invalid_redirect_uri");
    assert.equal(errorOf({ redirect_uris: Array(6).fill(RETURN) }), "invalid_redirect_uri");
    for (const given of [null, "x", { ...body, token_endpoint_auth_method: "private_key_jwt" }])
      assert.equal(errorOf(given), "invalid_client_metadata");
  });

  it("sends nothing anywhere when the app or its address is not known", () => {
    const base = {
      ...{ client_id: register().id, redirect_uri: RETURN, response_type: "code", state: "s" },
      ...{ code_challenge: hash(VERIFIER), code_challenge_method: "S256" },
    };
    const read = (patch: Record<string, string>, more = "") =>
      readAuthorize(
        KEY,
        new URLSearchParams(`${String(new URLSearchParams({ ...base, ...patch }))}${more}`),
        WHERE,
      );
    assert.equal(read({}).kind, "request");
    for (const patch of [
      { client_id: "x" },
      { client_id: register("none", OTHER_KEY).id },
      { client_id: forged("hail-code-v1", payloadOf(base.client_id)) },
      { client_id: forged("hail-app-v1", { ...payloadOf(base.client_id), more: 1 }) },
      { client_id: forged("hail-app-v1", "text") },
      { redirect_uri: "https://claude.com/api/mcp/auth_callback" },
      { redirect_uri: "" },
      { state: "x".repeat(1025) },
      { state: "ä" },
    ])
      assert.deepEqual(read(patch), { kind: "refused" }, JSON.stringify(patch));
    assert.deepEqual(read({}, "&state=s"), { kind: "refused" });
    for (const [patch, error] of [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ resource: "https://example.invalid/mcp" }, "invalid_target"],
    ] as const) {
      const answer = read(patch);
      assert.ok(answer.kind === "redirect");
      const { searchParams, origin } = new URL(answer.to);
      assert.deepEqual(
        [origin, Object.fromEntries(searchParams)],
        ["https://claude.ai", { error, state: "s", iss: ORIGIN }],
      );
    }
  });

  it("takes a consent only from the same person in the same browser, for ten minutes", () => {
    const who = { account: "1001", browser: "cookie" };
    const request = requestOf(register().id);
    const token = consentToken(KEY, request, who, NOW);
    assert.equal(token.includes("cookie"), false);
    assert.deepEqual(readConsent(KEY, token, who, NOW), request);
    assert.equal(readConsent(KEY, token, { ...who, account: "1002" }, NOW), null);
    assert.equal(readConsent(KEY, token, { ...who, browser: "other" }, NOW), null);
    assert.equal(readConsent(KEY, token, who, later(10 * MINUTE)), null);
    assert.equal(readConsent(OTHER_KEY, token, who, NOW), null);
    assert.equal(readConsent(KEY, null, who, NOW), null);
  });

  it("takes no code that is wrong in anything, and notes none of those as used", async () => {
    const { id } = register();
    const code = issueCode(KEY, requestOf(id), "1001", NOW);
    const own = payloadOf(code);
    const { useOnce, asked } = notes();
    const errorOf = async (form: URLSearchParams, now = NOW) =>
      (await exchange(KEY, { form }, { now, useOnce })).body["error"];
    const [text = "", signature = ""] = code.split(".");
    const other = register("client_secret_post").id;
    const cases: Record<string, URLSearchParams> = {
      "another signature": formFor(`${text}.${signature.slice(1)}A`, id),
      "another key": formFor(forged("hail-code-v1", own, OTHER_KEY), id),
      "another purpose": formFor(forged("hail-refresh-v1", own), id),
      "one part more": formFor(`${code}.x`, id),
      "not JSON": formFor(
        `x.${createHmac("sha256", KEY).update("hail-code-v1\nx").digest("base64url")}`,
        id,
      ),
      "too long": formFor("x".repeat(5000), id),
      "an account that is no number": formFor(forged("hail-code-v1", { ...own, account: "x" }), id),
      "a field more": formFor(forged("hail-code-v1", { ...own, more: 1 }), id),
      "another app": formFor(issueCode(KEY, requestOf(other), "1001", NOW), id),
      "another address": formFor(code, id, {
        redirect_uri: "https://claude.com/api/mcp/auth_callback",
      }),
      "another verifier": formFor(code, id, { code_verifier: "x".repeat(43) }),
      "a short verifier": formFor(code, id, { code_verifier: "x" }),
      none: formFor("", id),
    };
    for (const [name, form] of Object.entries(cases))
      assert.equal(await errorOf(form), "invalid_grant", name);
    assert.equal(await errorOf(formFor(code, id), later(MINUTE)), "invalid_grant");
    const twice = formFor(code, id);
    twice.append("code", code);
    assert.equal(await errorOf(twice), "invalid_request");
    assert.equal(await errorOf(formFor(code, id, { x: "x".repeat(17_000) })), "invalid_request");
    assert.equal(
      await errorOf(formFor(code, id, { grant_type: "password" })),
      "unsupported_grant_type",
    );
    assert.deepEqual(asked, []);
    assert.equal(await errorOf(formFor(code, id)), undefined);
    assert.equal(await errorOf(formFor(code, id)), "invalid_grant", "a code is good once");
  });

  it("knows an app by its secret", async () => {
    const { id, secret } = register("client_secret_basic");
    const form = () => formFor(issueCode(KEY, requestOf(id), "1001", NOW), id);
    const { useOnce } = notes();
    const statusOf = async (patch: Record<string, string>, authorization?: string) => {
      const sent = form();
      for (const [key, value] of Object.entries(patch)) sent.set(key, value);
      const given = { form: sent, ...(authorization === undefined ? {} : { authorization }) };
      return (await exchange(KEY, given, { now: NOW, useOnce })).status;
    };
    assert.equal(await statusOf({ client_secret: secret }), 200, "in the form as well");
    assert.equal(await statusOf({}), 401);
    assert.equal(
      await statusOf({ client_secret: register("client_secret_post").secret + "x" }),
      401,
    );
    assert.equal(await statusOf({ client_id: "x", client_secret: secret }), 401);
    assert.equal(await statusOf({ client_secret: secret }, "Basic %"), 401);
    assert.equal(await statusOf({ client_secret: secret }, "Bearer x"), 401);
  });

  it("renews once more only while an answer may have got lost", async () => {
    let now = NOW;
    const { useOnce } = notes(() => now);
    const { id } = register();
    const first = await exchange(
      KEY,
      { form: formFor(issueCode(KEY, requestOf(id), "1001", NOW), id) },
      { now, useOnce },
    );
    const refresh = String(first.body["refresh_token"]);
    const renew = async (token: string, at: Date, clientId = id) => {
      now = at;
      const form = new URLSearchParams({
        ...{ grant_type: "refresh_token", refresh_token: token, client_id: clientId },
      });
      const { status, body } = await exchange(KEY, { form }, { now, useOnce });
      if (status === 200) ids.add(payloadOf(String(body["refresh_token"]))["id"]);
      return status;
    };
    const ids = new Set<unknown>();
    assert.equal(await renew(refresh, later(DAY)), 200);
    assert.equal(await renew(refresh, later(DAY + 10 * MINUTE)), 200);
    assert.equal(ids.size, 1, "asked twice, it is the same next token");
    assert.equal(await renew(refresh, later(DAY + 11 * MINUTE)), 400);
    const old = forged("hail-refresh-v1", { ...payloadOf(refresh), until: NOW.getTime() });
    assert.equal(await renew(old, NOW), 400);
    const other = registerApp(
      KEY,
      { redirect_uris: [RETURN], token_endpoint_auth_method: "none" },
      { ...WHERE, now: later(1) },
    );
    assert.equal(await renew(refresh, later(DAY), String(other.body["client_id"])), 400);
    assert.equal(await renew(String(first.body["access_token"]), NOW), 400);
  });

  it("lets no other token answer a question", () => {
    const until = later(DAY).getTime();
    const grant = { client: hash("x"), account: "1001", until };
    const read = (header?: string) => readAccess(KEY, header, NOW);
    assert.equal(read(`Bearer ${forged("hail-access-v1", grant)}`), "1001");
    for (const token of [
      forged("hail-refresh-v1", grant),
      forged("hail-session-v1", grant),
      forged("hail-access-v1", grant, OTHER_KEY),
      forged("hail-access-v1", { ...grant, account: 1001 }),
      forged("hail-access-v1", { ...grant, until: "x" }),
    ])
      assert.equal(read(`Bearer ${token}`), null);
    assert.deepEqual([read(), read("Bearer "), read("Basic eA==")], [null, null, null]);
  });

  it("tells an app where the sign-in is", () => {
    const { resource, server } = metadataOf(ORIGIN);
    assert.deepEqual(resource.authorization_servers, [server.issuer]);
    assert.equal(resource.resource, `${ORIGIN}/mcp`);
    assert.equal(
      challengeHeader(ORIGIN),
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });
});
