import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createBench } from "../../../scripts/live-check/bench.js";
import { cleanUp, describeCleanup } from "../../../scripts/live-check/cleanup.js";
import { GitHubApi } from "../../../src/forge/github/api.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import { HostError } from "../../../src/forge/types.js";
import { API, StubTransport } from "../../forge/github/stubTransport.js";
import type { StubReply } from "../../forge/github/stubTransport.js";

const REPO = { forgeId: "main", slug: "octo-org/widgets-testbed" };
const base = "/repos/octo-org/widgets-testbed";
const OWNER = { appId: 1001, selfId: 9001, defaultBranch: "main" };
const [MAIN, OWN, PERSON] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const app = (id: number) => ({ performed_via_github_app: { id }, user: { id: 9001 } });
const account = (id: number) => ({ user: { id } });

const TIPS = { main: MAIN, "live-check-rules": PERSON, "live-check/r1/head": OWN };

function setup(
  removal: (url: string) => StubReply | Error = () => ({ status: 204 }),
  tips: Readonly<Record<string, string>> = TIPS,
) {
  const stub = new StubTransport();
  const lists: Readonly<Record<string, unknown>> = {
    "issues/comments": [
      { id: 1, ...app(1001) },
      { id: 2, ...app(1002) },
      { id: 3, ...account(7) },
    ],
    "pulls/comments": [{ id: 4, ...account(9001) }],
    pulls: [
      { number: 1, state: "open", title: "Live check: x", ...account(9001) },
      { number: 2, state: "closed", title: "Live check: x", ...account(9001) },
      { number: 3, state: "open", title: "Fix", ...account(9001) },
      { number: 4, state: "open", title: "Live check: x", ...account(7) },
    ],
    branches: Object.entries(tips).map(([name, sha]) => ({ name, commit: { sha } })),
    labels: [{ name: "bug" }, { name: "live-check/r1" }],
  };
  for (const [path, json] of Object.entries(lists)) {
    stub.on("GET", new RegExp(`^${base}/${path}\\?`, "u"), { json });
  }
  stub.on("GET", `${base}/commits/${OWN}`, { json: { author: { id: 9001 } } });
  stub.on("GET", `${base}/commits/${PERSON}`, { json: { author: null } });
  for (const method of ["DELETE", "PATCH"]) {
    stub.on(method, /./u, ({ url = "" }) => removal(url));
  }
  const api = new GitHubApi({ transport: stub, apiUrl: API });
  const removals = () =>
    stub.requests
      .filter(({ method }) => method !== "GET")
      .map(({ method, url = "" }) => `${method} ${url.slice(API.length + base.length)}`);
  return { api, stub, removals };
}

describe("live check: the cleanup", () => {
  it("takes away the tool's own things and nothing else", async () => {
    const { api, stub, removals } = setup();
    const cleaned = await cleanUp(api, REPO, OWNER, UNPACED);
    assert.deepEqual(removals(), [
      "DELETE /issues/comments/1",
      "DELETE /pulls/comments/4",
      "PATCH /pulls/1",
      "DELETE /git/refs/heads/live-check/r1/head",
      "DELETE /labels/live-check%2Fr1",
    ]);
    const patch = stub.requests.find(({ method }) => method === "PATCH");
    assert.deepEqual(patch?.body, { state: "closed" });
    assert.deepEqual(cleaned.failed, []);
    assert.match(describeCleanup(cleaned).join("\n"), /Stays.*: 2 pull request/u);
  });

  it("leaves a branch whose last commit is not the App's, and says so", async () => {
    const tips = { ...TIPS, "live-check/mine": PERSON, "live-check/r1/base": MAIN };
    const { api, removals } = setup(undefined, tips);
    const cleaned = await cleanUp(api, REPO, OWNER, UNPACED);
    const deleted = removals().filter((line) => line.includes("/refs/"));
    assert.deepEqual(deleted, [
      "DELETE /git/refs/heads/live-check/r1/head",
      "DELETE /git/refs/heads/live-check/r1/base",
    ]);
    assert.match(cleaned.failed.join(), /1 branch\(es\) under live-check\/, left alone/u);
  });

  it("takes the branches of its own run, whoever wrote their last commit", async () => {
    const tips = { ...TIPS, "live-check/r2/base": PERSON, "live-check/r22/base": PERSON };
    const { api, removals } = setup(undefined, tips);
    await cleanUp(api, REPO, { ...OWNER, run: "r2" }, UNPACED);
    const deleted = removals().filter((line) => line.includes("/refs/"));
    assert.deepEqual(deleted, [
      "DELETE /git/refs/heads/live-check/r1/head",
      "DELETE /git/refs/heads/live-check/r2/base",
    ]);
  });

  it("goes on after a failure and says what is left, without the text of the error", async () => {
    const { api, removals } = setup((url) =>
      url.includes("comments") ? new HostError("forbidden", "secret words") : { status: 204 },
    );
    const said = describeCleanup(await cleanUp(api, REPO, OWNER, UNPACED)).join("\n");
    assert.equal(removals().length, 5);
    assert.match(said, /NOT cleaned up: one of the comments \(forbidden\)/u);
    assert.match(said, /--clean/u);
    assert.doesNotMatch(said, /secret/u);
  });

  it("counts what is already gone as no failure", async () => {
    const { api } = setup(() => new HostError("not_found", "gone"));
    assert.deepEqual((await cleanUp(api, REPO, OWNER, UNPACED)).failed, []);
  });
});

describe("live check: the set-up side", () => {
  it("makes a branch with one file of its own and remarks on that file", async () => {
    const [start, made] = ["a".repeat(40), "b".repeat(40)];
    const stub = new StubTransport()
      .on("GET", `${base}/branches/main`, { json: { commit: { sha: start } } })
      .on("POST", `${base}/git/refs`, { status: 201, json: {} })
      .on("PUT", `${base}/contents/live-check/r1/head.txt`, { json: { commit: { sha: made } } })
      .on("POST", `${base}/pulls/5/comments`, { status: 201, json: {} });
    const api = new GitHubApi({ transport: stub, apiUrl: API });
    const bench = createBench(api, REPO, "main", UNPACED, { start: () => undefined, end: () => 0 });
    assert.equal(await bench.makeBranch("live-check/r1/head", null), made);
    await bench.openThread({ repo: REPO, number: 5 }, made);
    const [, ref, file, remark] = stub.requests.map(({ body }) => body as Record<string, unknown>);
    assert.deepEqual(ref, { ref: "refs/heads/live-check/r1/head", sha: start });
    assert.equal(file?.["branch"], "live-check/r1/head");
    assert.equal(remark?.["path"], "live-check/r1/head.txt");
    assert.equal(remark?.["commit_id"], made);
  });
});
