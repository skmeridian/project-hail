import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";

import { EXIT, runLiveCheck } from "../../../scripts/live-check/run.js";
import { MARKER_PATH, markerText } from "../../../scripts/live-check/safety.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { SteppingClock } from "../../forge/stubFetch.js";

const SLUG = "octo-org/widgets-testbed";
const TIP = "a".repeat(40);
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  ...{ type: "pkcs1", format: "pem" },
});
const base = `/repos/${SLUG}`;
const marker = (text: string) => ({ content: Buffer.from(text).toString("base64") });

/** What an invented test repository answers, by path. Everything else is not there. */
const ANSWERS: Readonly<Record<string, unknown>> = {
  [`${base}/installation`]: { id: 7 },
  "/app/installations/7/access_tokens": {
    ...{ token: "invented-token", expires_at: "2099-01-01T00:00:00Z" },
  },
  [base]: {
    ...{ id: 5001, full_name: SLUG, fork: false, archived: false, default_branch: "main" },
  },
  [`${base}/branches`]: [{ name: "main", commit: { sha: TIP } }],
  [`${base}/git/trees/${TIP}`]: {
    truncated: false,
    tree: [{ type: "blob", path: MARKER_PATH, sha: "b".repeat(40) }],
  },
  [`${base}/git/blobs/${"b".repeat(40)}`]: marker(markerText(SLUG, 5001)),
  [`${base}/issues`]: [],
  [`${base}/tags`]: [],
  [`${base}/releases`]: [],
  [`${base}/pulls`]: [],
};

async function run(change: Readonly<Record<string, unknown>> = {}, key = KEY.toString()) {
  const answers: Readonly<Record<string, unknown>> = { ...ANSWERS, ...change };
  const sent: { method: string; path: string; body: string }[] = [];
  const fetch: FetchFn = (url, init) => {
    const { pathname } = new URL(url);
    sent.push({ method: init.method, path: pathname, body: init.body ?? "" });
    const body = answers[pathname];
    return Promise.resolve({
      status: body === undefined ? 404 : 200,
      headers: {
        forEach: (callback) => {
          callback("application/json", "content-type");
        },
      },
      text: () => Promise.resolve(JSON.stringify(body ?? { message: "secret words" })),
    });
  };
  const out: string[] = [];
  const code = await runLiveCheck({
    argv: [SLUG],
    env: {
      HAIL_LIVE_CHECK_REPOSITORY: SLUG,
      HAIL_LIVE_CHECK_APP_ID: "1001",
      HAIL_LIVE_CHECK_APP_KEY_FILE: "private/place.pem",
    },
    files: {
      readText: () => (key === "" ? Promise.reject(new Error("no")) : Promise.resolve(key)),
    },
    ...{ fetch, clock: new SteppingClock() },
    write: (line) => out.push(line),
  });
  return { code, sent, text: out.join("\n") };
}

describe("live check: a run", () => {
  it("reads through the adapter and writes nothing", async () => {
    const { code, sent, text } = await run();
    assert.match(text, /\| repo\.defaultBranch \| .* \| pass \|/u);
    assert.match(text, /\| prs\.list \(open\) \| .* \| pass \| 0 open \|/u);
    assert.match(text, /Nothing was written\./u);
    assert.equal(
      code,
      EXIT.failed,
      "what is not there in this invented repository counts as failed",
    );
    for (const { method, path: where, body } of sent) {
      if (method === "GET") continue;
      if (where === "/graphql") assert.match(body, /^\{"query":"\s*query\b/u);
      else assert.equal(where, "/app/installations/7/access_tokens");
    }
    assert.doesNotMatch(text, /refused before it was sent/u);
  });

  it("prints no value of a setting, no credential and nothing the code host said", async () => {
    const { text } = await run();
    assert.doesNotMatch(text, /place\.pem|PRIVATE KEY|invented-token|1001|octo-org|secret words/u);
  });

  it("checks nothing in a repository with a foreign branch", async () => {
    const branches = ["main", "feature"].map((name) => ({ name, commit: { sha: TIP } }));
    const { code, sent, text } = await run({ [`${base}/branches`]: branches });
    assert.equal(code, EXIT.refused);
    assert.match(text, /1 branch\(es\) that this tool did not make/u);
    assert.ok(!sent.some(({ path: where }) => where === "/graphql"), "no check began");
  });

  it("shows the text of the marker when there is none, and does not write it", async () => {
    const tree = { truncated: false, tree: [] };
    const { code, sent, text } = await run({ [`${base}/git/trees/${TIP}`]: tree });
    assert.equal(code, EXIT.refused);
    assert.ok(text.includes(markerText(SLUG, 5001)));
    assert.deepEqual(new Set(sent.map(({ method }) => method)), new Set(["GET", "POST"]));
  });

  for (const [what, change] of [
    ["a list of files that was cut off", { [`${base}/git/trees/${TIP}`]: { truncated: true } }],
    ["a list that cannot be read", { [`${base}/issues`]: undefined }],
  ] as const) {
    it(`refuses after ${what}`, async () => {
      const { code, text } = await run(change);
      assert.equal(code, EXIT.refused);
      assert.match(text, /could not be read whole/u);
    });
  }

  it("refuses a key that cannot be read, or is none, before anything is sent", async () => {
    for (const key of ["", "not a key"]) {
      const { code, sent, text } = await run({}, key);
      assert.equal(code, EXIT.refused);
      assert.deepEqual(sent, []);
      assert.match(text, /HAIL_LIVE_CHECK_APP_KEY_FILE/u);
    }
  });
});
