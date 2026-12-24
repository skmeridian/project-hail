import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyError } from "../../../src/core/types.js";
import { RateLimited, isHostError } from "../../../src/forge/types.js";
import {
  createGiteaContext,
  encodeRef,
  normaliseBaseUrl,
} from "../../../src/forge/gitea/context.js";
import { repoPath, splitSlug, withQuery } from "../../../src/forge/gitea/context.js";
import { giteaErrorFor, kindForStatus, retryTime } from "../../../src/forge/gitea/errors.js";
import { createGiteaTokenProvider } from "../../../src/forge/gitea/tokens.js";
import { StubTransport, repo } from "./stubTransport.js";

const now = new Date("2026-01-01T00:00:00Z");

describe("gitea error mapping", () => {
  it("maps each documented status to an error kind", () => {
    const cases: [number, string | null][] = [
      [200, null],
      [204, null],
      [304, null],
      [400, "validation"],
      [401, "forbidden"],
      [403, "forbidden"],
      [404, "not_found"],
      [405, "validation"],
      [409, "conflict"],
      [413, "forbidden"],
      [422, "validation"],
      [423, "forbidden"],
      [429, "rate_limited"],
      [500, "transient"],
      [502, "transient"],
      [503, "transient"],
    ];
    for (const [status, kind] of cases) assert.equal(kindForStatus(status), kind, String(status));
  });

  it("turns a 429 into a wait, never into a final failure", () => {
    const err = giteaErrorFor(429, { "retry-after": "120" }, "slow down", now);
    assert.ok(err instanceof RateLimited);
    assert.equal(err.scope, "secondary");
    assert.equal(err.resetAt.toISOString(), "2026-01-01T00:02:00.000Z");
    assert.equal(classifyError(err).retryClass, "rate-limited");
  });

  it("reads Retry-After as seconds or a date and falls back to a fixed wait", () => {
    const iso = (value: string | undefined): string => retryTime(value, now).toISOString();
    assert.equal(iso("5"), "2026-01-01T00:00:05.000Z");
    assert.equal(iso("Thu, 01 Jan 2026 00:10:00 GMT"), "2026-01-01T00:10:00.000Z");
    assert.equal(iso("Wed, 31 Dec 2025 00:00:00 GMT"), "2026-01-01T00:00:00.000Z");
    assert.equal(iso(undefined), "2026-01-01T00:01:00.000Z");
    assert.equal(iso("soon"), "2026-01-01T00:01:00.000Z");
  });

  it("classifies server errors as retryable and client errors as final", () => {
    const down = giteaErrorFor(503, {}, undefined, now);
    assert.ok(isHostError(down, "transient"));
    assert.equal(classifyError(down).retryClass, "transient");
    const missing = giteaErrorFor(404, {}, "x".repeat(1000), now);
    assert.ok(isHostError(missing, "not_found"));
    assert.equal(missing.status, 404);
    assert.ok(missing.message.length < 400);
    assert.equal(classifyError(missing).retryClass, "fatal");
    assert.equal(giteaErrorFor(201, {}, undefined, now), null);
  });
});

describe("gitea configuration", () => {
  it("normalises a base URL and keeps a sub-path", () => {
    assert.equal(normaliseBaseUrl("https://forge.example/"), "https://forge.example");
    assert.equal(
      normaliseBaseUrl("http://forge.example:3000/git//"),
      "http://forge.example:3000/git",
    );
  });

  it("refuses base URLs that are unusable or would leak a credential", () => {
    const bad = ["forge.example", "ftp://forge.example", "https://forge.example/?a=1"];
    bad.push("https://forge.example/#x", `https://alice:${"pw"}@forge.example`);
    for (const url of bad) assert.throws(() => normaliseBaseUrl(url), TypeError, url);
  });

  it("validates options at start-up", () => {
    const base = {
      forgeId: "forge",
      defaultForgeId: "main",
      baseUrl: "https://forge.example",
      flavor: "gitea" as const,
      transport: new StubTransport(),
      tokens: createGiteaTokenProvider({ bot: "invented-bot-token" }),
      botLogin: "hail-bot",
      webhookSecrets: [],
    };
    assert.equal(createGiteaContext(base).pageSize, 50);
    assert.throws(() => createGiteaContext({ ...base, forgeId: "bad id" }), TypeError);
    assert.throws(() => createGiteaContext({ ...base, pageSize: 0 }), TypeError);
    assert.throws(() => createGiteaContext({ ...base, maxPages: 1.5 }), TypeError);
    assert.throws(() => createGiteaContext({ ...base, botLogin: " " }), TypeError);
  });

  it("builds paths that untrusted names cannot escape", () => {
    assert.equal(repoPath(repo, "/pulls/7"), "/api/v1/repos/octo-org/widgets/pulls/7");
    assert.equal(
      repoPath({ forgeId: "forge", slug: "octo-org/wid?gets" }),
      "/api/v1/repos/octo-org/wid%3Fgets",
    );
    assert.equal(encodeRef("feature/a b?c"), "feature/a%20b%3Fc");
    assert.equal(withQuery("/x", { a: "1 2", b: undefined, c: 3 }), "/x?a=1+2&c=3");
    assert.equal(withQuery("/x", {}), "/x");
    for (const slug of ["widgets", "a/b/c", "a//b", "a/b#1"]) {
      assert.throws(
        () => splitSlug(slug),
        (err) => isHostError(err, "validation"),
        slug,
      );
    }
  });
});

describe("gitea tokens", () => {
  it("presents tokens with the documented scheme, per identity", async () => {
    const tokens = createGiteaTokenProvider({
      bot: " invented-bot-token ",
      operator: "invented-op",
    });
    assert.deepEqual(await tokens.token({}), { value: "invented-bot-token", scheme: "token" });
    assert.deepEqual(await tokens.token({ identity: "operator" }), {
      value: "invented-op",
      scheme: "token",
    });
    tokens.invalidate({});
    assert.equal((await tokens.token({ identity: "bot" })).value, "invented-bot-token");
  });

  it("refuses an empty bot token and an unconfigured operator without echoing a value", async () => {
    assert.throws(() => createGiteaTokenProvider({ bot: "  " }), TypeError);
    const tokens = createGiteaTokenProvider({ bot: "invented-bot-token" });
    await assert.rejects(tokens.token({ identity: "operator" }), (err) => {
      return err instanceof TypeError && !err.message.includes("invented-bot-token");
    });
  });
});
