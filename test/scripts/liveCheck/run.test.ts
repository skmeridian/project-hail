import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  "/graphql": { data: { viewer: { __typename: "Bot", login: "hail-bot", databaseId: 9001 } } },
};

interface Setting {
  readonly key?: string;
  readonly shared?: boolean | null;
  readonly option?: string;
  /** The user stops at once. */
  readonly stop?: boolean;
}

async function run(change: Readonly<Record<string, unknown>> = {}, setting: Setting = {}) {
  const { key = KEY.toString(), shared = false, option = "" } = setting;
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
  const folders: string[] = [];
  const code = await runLiveCheck({
    argv: option === "" ? [SLUG] : [SLUG, option],
    env: {
      HAIL_LIVE_CHECK_REPOSITORY: SLUG,
      HAIL_LIVE_CHECK_APP_ID: "1001",
      HAIL_LIVE_CHECK_WRITE: "yes",
      HAIL_LIVE_CHECK_APP_KEY_FILE: "private/place.pem",
    },
    files: {
      readText: () => (key === "" ? Promise.reject(new Error("no")) : Promise.resolve(key)),
    },
    onStop: (stop) => {
      if (setting.stop === true) stop();
    },
    sharedFile: () => Promise.resolve(shared),
    ...{ fetch, clock: new SteppingClock() },
    // The scripted code host makes no branch, so no step gets as far as git.
    exec: { run: () => assert.fail("a process was started") },
    makeFolder: async () => {
      const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "hail-live-check-test-")));
      folders.push(dir);
      return { path: dir, remove: () => rm(dir, { recursive: true }) };
    },
    write: (line) => out.push(line),
  });
  for (const dir of folders) await assert.rejects(stat(dir), "a folder was left behind");
  return { code, sent, folders: folders.length, text: out.join("\n") };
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
    assert.ok(!sent.some(({ path: where }) => where === "/rate_limit"), "no check began");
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

  it("refuses a key file that others can read, and goes on where the system cannot say", async () => {
    const { code, sent, text } = await run({}, { shared: true });
    assert.equal(code, EXIT.refused);
    assert.deepEqual(sent, []);
    assert.match(text, /APP_KEY_FILE names must belong to you alone/u);
    const unknown = await run({}, { shared: null });
    assert.notEqual(unknown.code, EXIT.refused);
    assert.match(unknown.text, /Not checked on this system: .* key file/u);
  });

  const writes = (sent: readonly { method: string; path: string }[]) =>
    sent
      .filter(({ method, path }) => method !== "GET" && !/graphql|access_tokens/u.test(path))
      .map(({ method, path }) => `${method} ${path.slice(base.length)}`);
  const mine = { performed_via_github_app: { id: 1001 }, user: { id: 9001 } };
  const LEFT = {
    [`${base}/branches/main`]: { commit: { sha: TIP } },
    [`${base}/issues/comments`]: [{ id: 31, ...mine }],
    [`${base}/pulls/comments`]: [],
    [`${base}/labels`]: [{ name: "live-check/r1" }, { name: "bug" }],
  };

  it("says without --write what it would write", async () => {
    const { text } = await run();
    assert.match(text, /With --write and HAIL_LIVE_CHECK_WRITE=yes it would try:/u);
    assert.match(text, /- comments\.post: post a comment/u);
  });

  it("cleans up after steps that failed", async () => {
    const { code, sent, folders, text } = await run(LEFT, { option: "--write" });
    assert.equal(code, EXIT.failed);
    assert.equal(folders, 1, "the checkouts get a folder of the run's own, gone at the end");
    const all = writes(sent);
    assert.equal(all[0], "POST /git/refs", "the first step was tried");
    assert.ok(!all.includes("POST /pulls"), "a step whose set-up failed was not");
    assert.deepEqual(all.slice(-2), [
      "DELETE /issues/comments/31",
      "DELETE /labels/live-check%2Fr1",
    ]);
    assert.match(text, /\| set-up: two branches \| \w+ \| ok: .* \| UNEXPECTED \|/u);
    assert.doesNotMatch(text, /secret words|octo-org|1001|9001/u);
  });

  it("tries nothing more once the user stops it, and still cleans up", async () => {
    const { sent, text } = await run(LEFT, { option: "--write", stop: true });
    assert.deepEqual(writes(sent), [
      "DELETE /issues/comments/31",
      "DELETE /labels/live-check%2Fr1",
    ]);
    assert.match(text, /Stopping\./u);
  });

  it("only cleans up with --clean", async () => {
    const { sent, text } = await run(LEFT, { option: "--clean" });
    assert.equal(writes(sent).length, 2);
    assert.doesNotMatch(text, /Our fake/u);
  });

  it("does not write when the code host does not name its account, but still cleans up", async () => {
    const nameless = { ...LEFT, "/graphql": { data: { viewer: { login: "hail-bot" } } } };
    const { code, sent, text } = await run(nameless, { option: "--write" });
    assert.equal(code, EXIT.refused);
    assert.deepEqual(writes(sent), []);
    assert.match(text, /does not name the App's own account/u);
    assert.equal(writes((await run(nameless, { option: "--clean" })).sent).length, 2);
  });

  it("refuses a branch under its prefix whose last commit is not the App's", async () => {
    const [own, person] = ["c".repeat(40), "d".repeat(40)];
    const branches = (tip: string) => ({
      [`${base}/branches`]: [
        { name: "main", commit: { sha: TIP } },
        { name: "live-check/r1/base", commit: { sha: TIP } },
        { name: "live-check/r1/head", commit: { sha: tip } },
      ],
      [`${base}/commits/${own}`]: { author: { id: 9001 } },
      [`${base}/commits/${person}`]: { author: { id: 7 } },
    });
    assert.notEqual((await run(branches(own))).code, EXIT.refused);
    const { code, sent, text } = await run({ ...LEFT, ...branches(person) }, { option: "--clean" });
    assert.equal(code, EXIT.refused);
    assert.deepEqual(writes(sent), []);
    assert.match(text, /1 last commit\(s\) of branches under live-check\//u);
  });

  it("writes nothing with --write in a repository that holds something foreign", async () => {
    const releases = { [`${base}/releases`]: [{ id: 1 }] };
    const { code, sent } = await run({ ...LEFT, ...releases }, { option: "--write" });
    assert.equal(code, EXIT.refused);
    assert.deepEqual(writes(sent), []);
  });

  it("says which proof of its own pull requests the code host gives", async () => {
    const opened = { title: "Live check: x", pull_request: {}, user: { id: 9001 } };
    const { text } = await run({ [`${base}/issues`]: [opened] });
    assert.match(text, /names the App's own account: yes/u);
    assert.match(text, /names the App that opened them: 0 of 1/u);
  });

  it("refuses a key that cannot be read, or is none, before anything is sent", async () => {
    for (const key of ["", "not a key"]) {
      const { code, sent, text } = await run({}, { key });
      assert.equal(code, EXIT.refused);
      assert.deepEqual(sent, []);
      assert.match(text, /HAIL_LIVE_CHECK_APP_KEY_FILE/u);
    }
  });
});
