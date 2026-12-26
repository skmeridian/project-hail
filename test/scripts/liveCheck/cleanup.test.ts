import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createBench } from "../../../scripts/live-check/bench.js";
import { cleanUp, describeCleanup } from "../../../scripts/live-check/cleanup.js";
import { isOwnTip } from "../../../scripts/live-check/inventory.js";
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

  it("leaves a branch at the default tip whose name the tool does not make", async () => {
    const tips = { ...TIPS, "live-check/notes": MAIN, "live-check/r1/other/head": MAIN };
    const { api, removals } = setup(undefined, tips);
    const cleaned = await cleanUp(api, REPO, { ...OWNER, run: "r9" }, UNPACED);
    const deleted = removals().filter((line) => line.includes("/refs/"));
    assert.deepEqual(deleted, ["DELETE /git/refs/heads/live-check/r1/head"]);
    assert.match(cleaned.failed.join(), /2 branch\(es\) under live-check\/, left alone/u);
  });

  it("takes a pull request out of the queue before it closes it", async () => {
    const order: string[] = [];
    const { api, removals } = setup((url) => {
      if (url.endsWith("/pulls/1")) order.push("close");
      return { status: 204 };
    });
    const leaveQueue = (number: number): Promise<void> => {
      order.push(`leave ${String(number)}`);
      return Promise.resolve();
    };
    const cleaned = await cleanUp(api, REPO, OWNER, UNPACED, leaveQueue);
    assert.deepEqual(cleaned.failed, []);
    const leaveAt = order.indexOf("leave 1");
    assert.ok(leaveAt >= 0 && leaveAt < order.indexOf("close"));
    assert.deepEqual(
      order.filter((line) => line.startsWith("leave")),
      ["leave 1"],
    );
    assert.ok(removals().includes("PATCH /pulls/1"));
  });

  it("goes on when leaving the queue fails, and keeps that error's text out", async () => {
    const { api, removals } = setup();
    const leaveQueue = (): Promise<void> =>
      Promise.reject(new HostError("forbidden", "secret words"));
    const said = describeCleanup(await cleanUp(api, REPO, OWNER, UNPACED, leaveQueue)).join("\n");
    assert.match(said, /still in the queue \(forbidden\)/u);
    assert.doesNotMatch(said, /secret/u);
    assert.ok(removals().includes("PATCH /pulls/1"));
    assert.equal(removals().length, 5);
  });

  it("counts a queue entry that is already gone as no failure", async () => {
    const { api, removals } = setup();
    const leaveQueue = (): Promise<void> => Promise.reject(new HostError("not_found", "gone"));
    assert.deepEqual((await cleanUp(api, REPO, OWNER, UNPACED, leaveQueue)).failed, []);
    assert.ok(removals().includes("PATCH /pulls/1"));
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

  it("creates the queue file without a blob id, and replaces the line with one", async () => {
    const start = "a".repeat(40);
    const made = "b".repeat(40);
    const next = "c".repeat(40);
    const blob = "d".repeat(40);
    const branch = "live-check/r1/queue/head";
    const file = `${base}/contents/live-check/queue.txt`;
    const puts: unknown[] = [];
    let gets = 0;
    const stub = new StubTransport()
      .on("POST", `${base}/git/refs`, { status: 201, json: {} })
      .on("GET", new RegExp(`^${file}\\?`, "u"), () => {
        gets += 1;
        return gets === 1 ? new HostError("not_found", "absent") : { json: { sha: blob } };
      })
      .on("PUT", file, (request) => {
        puts.push(request.body);
        return { json: { commit: { sha: puts.length === 1 ? made : next } } };
      });
    const api = new GitHubApi({ transport: stub, apiUrl: API });
    const bench = createBench(api, REPO, "main", UNPACED, { start: () => undefined, end: () => 0 });
    assert.equal(
      await bench.prepareFile(branch, start, "live-check/queue.txt", "A line of r1."),
      made,
    );
    assert.equal(
      await bench.prepareFile(branch, start, "live-check/queue.txt", "A line of r2."),
      next,
    );
    const body = (value: unknown): Record<string, unknown> => {
      assert.equal(typeof value, "object");
      assert.ok(value !== null);
      return value as Record<string, unknown>;
    };
    const [first, second] = [body(puts[0]), body(puts[1])];
    assert.equal(first["sha"], undefined);
    assert.equal(second["sha"], blob);
    assert.equal(first["branch"], branch);
    assert.equal(second["branch"], branch);
    const text = (record: Record<string, unknown>): string =>
      Buffer.from(String(record["content"]), "base64").toString("utf8");
    assert.equal(text(first), "A line of r1.\n");
    assert.equal(text(second), "A line of r2.\n");
  });
});

describe("live check: a branch at the default tip", () => {
  const api = new GitHubApi({
    transport: new StubTransport().on("GET", /./u, () => new Error("the author was asked")),
    apiUrl: API,
  });
  const own = (name: string, run?: string): Promise<boolean> =>
    isOwnTip(api, REPO, MAIN, {
      defaultTip: MAIN,
      selfId: 9001,
      name,
      ...(run === undefined ? {} : { run }),
    });

  it("is the tool's own only for a name a run makes, or for this run", async () => {
    assert.equal(await own("live-check/r1/head"), true);
    assert.equal(await own("live-check/r1/base"), true);
    assert.equal(await own("live-check/r1/queue/head"), true);
    assert.equal(await own("live-check/r1/push/base"), true);
    assert.equal(await own("live-check/r1/conflict/head"), true);
    assert.equal(await own("live-check/r1/lost-work/head"), true);
    assert.equal(await own("live-check/r1/lost-fail/base"), true);
    assert.equal(await own("live-check/note/head"), false);
    assert.equal(await own("live-check/r1/other/head"), false);
    assert.equal(await own("live-check/r1/lost-other/head"), false);
    assert.equal(await own("live-check/notes"), false);
    assert.equal(await own("live-check/r1"), false);
    assert.equal(await own("live-check/notes", "r9"), false);
    assert.equal(await own("live-check/r9/made-up", "r9"), true);
  });
});
