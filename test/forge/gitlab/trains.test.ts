import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGitLabApi } from "../../../src/forge/gitlab/api.js";
import { createGitLabCodeHost } from "../../../src/forge/gitlab/codeHost.js";
import { createGitLabTokenProvider } from "../../../src/forge/gitlab/tokens.js";
import { gitlabMergeTrains, gitlabPipelineReruns } from "../../../src/forge/gitlab/trains.js";
import { gitlabPipelines } from "../../../src/forge/gitlab/trains.js";
import { tailBytes } from "../../../src/forge/logTail.js";
import { HostError } from "../../../src/forge/types.js";
import { MR, PROJECT, SHA_A, SHA_B, mergeRequest, pr, repo } from "./fixtures.js";
import { StubTransport, ok, okText } from "./stubTransport.js";

const kind = (expected: string) => (err: unknown) =>
  err instanceof HostError && err.kind === expected;
const apiOver = (transport: StubTransport): ReturnType<typeof createGitLabApi> =>
  createGitLabApi({ transport, instance: "https://gitlab.example", forgeId: "gl" });
const CAR = `${PROJECT}/merge_trains/merge_requests/7`;

describe("gitlab merge trains", () => {
  it("is enabled only when the project says so", async () => {
    const transport = new StubTransport().on(
      "GET",
      PROJECT,
      ok({ merge_trains_enabled: true }),
      ok({ merge_trains_enabled: false }),
      ok({}),
    );
    const queue = gitlabMergeTrains(apiOver(transport));
    assert.equal(await queue.enabledFor(repo, "main"), true);
    assert.equal(await queue.enabledFor(repo, "main"), false);
    assert.equal(await queue.enabledFor(repo, "main"), false);
  });

  it("reads the entry, null when not on a train or already through", async () => {
    // The pipeline ran on the commit of the train, which is not the head of the merge request.
    const car = (status: string): object => ({
      id: 1,
      status,
      created_at: "2026-01-02T00:00:00Z",
      user: { id: 41, username: "hail-bot" },
      pipeline: { id: 9, sha: SHA_B, ref: "refs/merge-requests/7/train" },
    });
    const transport = new StubTransport()
      .on("GET", MR, ok(mergeRequest()))
      .on(
        "GET",
        CAR,
        ok(car("fresh")),
        ok(car("idle")),
        ok(car("merging")),
        ok(car("new_state")),
        ok(car("merged")),
      );
    const queue = gitlabMergeTrains(apiOver(transport));
    assert.deepEqual(await queue.entry(pr), {
      pr,
      headSha: SHA_A,
      state: "awaiting_checks",
      enqueuedAt: "2026-01-02T00:00:00Z",
      id: "1",
      enqueuedBy: { login: "hail-bot", id: "41" },
    });
    assert.equal((await queue.entry(pr))?.state, "queued");
    assert.equal((await queue.entry(pr))?.state, "locked");
    assert.equal((await queue.entry(pr))?.state, "unknown");
    assert.equal(await queue.entry(pr), null);
    transport.on("GET", CAR, new HostError("not_found", "404", 404));
    assert.equal(await queue.entry(pr), null);
    transport.on("GET", CAR, new HostError("forbidden", "403", 403));
    await assert.rejects(queue.entry(pr), kind("forbidden"));
  });

  it("enqueues at the expected head and leaves through cancel auto-merge", async () => {
    const transport = new StubTransport()
      .on("POST", CAR, ok({}, {}, 201))
      .on("POST", `${MR}/cancel_auto_merge`, ok({}, {}, 201));
    const queue = gitlabMergeTrains(apiOver(transport));
    await queue.enqueue(pr, SHA_A);
    assert.deepEqual(transport.requests[0]?.body, { sha: SHA_A });
    await queue.dequeue(pr);
    transport.on("POST", `${MR}/cancel_auto_merge`, new HostError("conflict", "not set", 409));
    await queue.dequeue(pr);
    transport.on("POST", CAR, new HostError("conflict", "sha", 409));
    await assert.rejects(queue.enqueue(pr, SHA_A), kind("head_moved"));
    await assert.rejects(queue.enqueue(pr, "main"), kind("validation"));
  });
});

describe("gitlab pipelines", () => {
  it("lists pipelines for a commit", async () => {
    const pipeline = {
      id: 88,
      sha: SHA_A,
      ref: "feature/widget",
      status: "failed",
      source: "push",
      web_url: "https://gitlab.example/p/88",
    };
    const transport = new StubTransport().on("GET", `${PROJECT}/pipelines`, ok([pipeline]));
    const runs = await gitlabPipelines(apiOver(transport)).list(repo, { headSha: SHA_A });
    assert.deepEqual(runs, [
      {
        id: "88",
        key: "push",
        ref: "feature/widget",
        headSha: SHA_A,
        status: "completed",
        conclusion: "failure",
        url: "https://gitlab.example/p/88",
      },
    ]);
    assert.equal(transport.query(0).get("sha"), SHA_A);
  });

  it("returns the bounded tail of each failed job's log", async () => {
    const transport = new StubTransport()
      .on(
        "GET",
        `${PROJECT}/pipelines/88/jobs`,
        ok([
          { id: 1, name: "test" },
          { id: 2, name: "lint" },
        ]),
      )
      .on("GET", `${PROJECT}/jobs/1/trace`, okText(`${"x".repeat(5000)}\nFAILED one\n`))
      .on("GET", `${PROJECT}/jobs/2/trace`, okText("lint error\n"));
    const ci = gitlabPipelines(apiOver(transport));
    const log = await ci.failedLog(repo, "88", 400);
    assert.ok(Buffer.byteLength(log) <= 400);
    assert.match(log, /=== job test \(1\) ===/u);
    assert.match(log, /earlier output truncated/u);
    assert.match(log, /FAILED one/u);
    assert.match(log, /lint error/u);
    assert.equal(transport.query(0).get("scope[]"), "failed");
    await assert.rejects(ci.failedLog(repo, "88/../x", 10), kind("validation"));
  });

  it("cuts on a character boundary", () => {
    const cut = tailBytes(`${"é".repeat(100)}end`, 40);
    assert.ok(Buffer.byteLength(cut) <= 40);
    assert.ok(!cut.includes("\uFFFD"));
    assert.equal(tailBytes("short", 40), "short");
  });

  it("retries a pipeline and tolerates a retry already under way", async () => {
    const path = `${PROJECT}/pipelines/88/retry`;
    const transport = new StubTransport().on("POST", path, ok({}, {}, 201));
    const ci = gitlabPipelineReruns(apiOver(transport));
    assert.equal("rerun" in gitlabPipelines(apiOver(transport)), false);
    await ci.rerun(repo, "88");
    transport.on("POST", path, new HostError("conflict", "running", 409));
    await ci.rerun(repo, "88");
    transport.on("POST", path, new HostError("forbidden", "no", 403));
    await assert.rejects(ci.rerun(repo, "88"), kind("forbidden"));
  });
});

describe("gitlab code host", () => {
  const tokens = createGitLabTokenProvider({ bot: () => "invented-token-value" });
  const build = (extra: object = {}) =>
    createGitLabCodeHost(
      { forgeId: "gl", defaultForgeId: "main", webhook: { secretToken: "s" }, ...extra },
      { transport: new StubTransport(), tokens, now: () => new Date(0) },
    );

  it("offers optional services exactly as the capabilities say", async () => {
    const plain = build();
    assert.equal(plain.kind, "gitlab");
    assert.equal(plain.instance, "https://gitlab.com");
    assert.equal(plain.capabilities.mergeQueue, false);
    assert.equal(plain.mergeQueue, undefined);
    assert.equal(plain.branchSync, undefined);
    assert.equal(typeof plain.threads.setResolved, "function");
    assert.notEqual(plain.labels, undefined);
    const trains = build({ mergeTrains: true, baseUrl: "https://git.example/gitlab/" });
    assert.notEqual(trains.mergeQueue, undefined);
    assert.equal(trains.instance, "https://git.example/gitlab");
    assert.equal(
      trains.repo.cloneUrl(repo),
      "https://git.example/gitlab/octo-group/tools/widgets.git",
    );
    assert.deepEqual(await plain.identity.gitCredentials(repo), {
      username: "oauth2",
      password: "invented-token-value",
    });
  });

  it("refuses an unacceptable base URL", () => {
    assert.throws(() => build({ baseUrl: "http://git.example" }), kind("validation"));
  });
});
