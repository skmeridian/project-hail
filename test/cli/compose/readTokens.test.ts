import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkReadTokens } from "../../../src/cli/compose/readTokens.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { JobNeed } from "../../../src/core/types.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const WRITER = "invented-writing-value";
const READER = "invented-reading-value";

interface Answer {
  readonly status?: number;
  readonly scopes?: string;
  readonly json?: Record<string, unknown>;
}

describe("the check of auth.read_token before a worker clones", () => {
  const check = async (
    answers: Readonly<Record<string, Answer>>,
    { reader = READER, needs = ["workspace", "agent"] as readonly JobNeed[] } = {},
  ) => {
    const auth = { type: "token", token: "${env:WRITER}", read_token: "${env:READER}" };
    const config = parseConfig(
      minimal({
        forges: {
          main: {
            kind: "github",
            auth,
            bot_id: "4000",
            webhook: { enabled: false },
            polling: { enabled: true },
          },
        },
        repos: Object.fromEntries(Object.keys(answers).map((slug) => [slug, { mode: "shadow" }])),
      }),
    );
    const seen: string[] = [];
    const fetch: FetchFn = (url, init) => {
      seen.push(`${init.method} ${url}`);
      assert.equal(init.headers["authorization"], `Bearer ${reader}`);
      const {
        status = 200,
        scopes,
        json = { id: 11 },
      } = answers[url.replace("https://api.github.com/repos/", "")] ?? assert.fail(url);
      return Promise.resolve({
        status,
        headers: {
          forEach: (callback) => {
            callback("application/json", "content-type");
            if (scopes !== undefined) callback(scopes, "x-oauth-scopes");
          },
        },
        text: () => Promise.resolve(JSON.stringify(json)),
      });
    };
    const log = new MemoryLogger();
    let warned = "";
    let refused = "";
    const values: Readonly<Record<string, string>> = {
      "${env:WRITER}": WRITER,
      "${env:READER}": reader,
    };
    const read = (setting: string | number) => Promise.resolve(values[String(setting)] ?? "");
    await checkReadTokens(
      config,
      { fetch, log, clock: new FakeClock(), secrets: { read } },
      {
        capabilities: new Set(needs),
        warn: (text) => {
          warned += text;
        },
      },
    ).catch((error: unknown) => {
      assert.ok(error instanceof ComposeError);
      refused = error.message;
    });
    const said = refused + warned + JSON.stringify(log.events);
    for (const value of [WRITER, READER]) assert.ok(!said.includes(value));
    return { seen, refused, warned, events: log.events.map((entry) => entry.name) };
  };

  it("refuses a classic token that can write, and asks nothing but reads", async () => {
    const { refused, seen } = await check({ "octo-org/widgets": { scopes: "repo" } });
    assert.match(refused, /^forges\.main\.auth\.read_token must not .*\(repo\).*GitHub App/u);
    assert.deepEqual(seen, ["GET https://api.github.com/repos/octo-org/widgets"]);
  });

  it("refuses when only the second repository shows that it can write", async () => {
    const { refused } = await check({
      "octo-org/widgets": {},
      "octo-org/gadgets": { json: { id: 12, allow_merge_commit: true } },
    });
    assert.match(refused, /Contents: write/u);
  });

  it("refuses the token that writes, given twice, before any request", async () => {
    const { refused, seen } = await check({ "octo-org/widgets": {} }, { reader: WRITER });
    assert.match(refused, /same token as auth\.token/u);
    assert.deepEqual(seen, []);
  });

  it("warns where nothing proves it, also when the token cannot see a repository", async () => {
    const missing = { status: 404, json: { message: "Not Found" } };
    for (const answer of [{}, missing]) {
      const { refused, warned, events } = await check({ "octo-org/widgets": answer });
      assert.equal(refused, "");
      assert.match(warned, /cannot prove .* Only a GitHub App/u);
      assert.deepEqual(events, ["forge.read-token-unproven.warn"]);
    }
  });

  it("says nothing about a classic token that only reads", async () => {
    const { refused, warned } = await check({ "octo-org/widgets": { scopes: "read:org" } });
    assert.equal(refused + warned, "");
  });

  it("does not start when the token could not be checked", async () => {
    const { refused } = await check({ "octo-org/widgets": { status: 401, json: {} } });
    assert.match(refused, /could not be checked: .*\(forbidden\)/u);
  });

  it("asks nothing on a worker that clones nothing", async () => {
    const { seen } = await check({ "octo-org/widgets": { scopes: "repo" } }, { needs: [] });
    assert.deepEqual(seen, []);
  });
});
