import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, isHostError } from "../../../src/forge/types.js";
import { GITEA_CAPABILITIES, createGiteaCodeHost } from "../../../src/forge/gitea/codeHost.js";
import { createGiteaTokenProvider } from "../../../src/forge/gitea/tokens.js";
import { R, StubTransport, pullFixture, repo } from "./stubTransport.js";

const pr = { repo, number: 7 };
const target = { kind: "pr", ...pr } as const;
const HEAD = "a".repeat(40);
const invalid = (err: unknown): boolean => isHostError(err, "validation");

function host(flavor: "gitea" | "forgejo" = "forgejo") {
  const transport = new StubTransport();
  const codeHost = createGiteaCodeHost({
    forgeId: "forge",
    defaultForgeId: "main",
    baseUrl: "https://forge.example",
    flavor,
    transport,
    tokens: createGiteaTokenProvider({ bot: "invented-bot-token", operator: "invented-op-token" }),
    botLogin: "hail-bot",
    webhookSecrets: ["invented-webhook-secret"],
  });
  const writes = (): string[] => transport.calls().filter((call) => !call.startsWith("GET"));
  return { codeHost, transport, writes };
}

describe("gitea code host", () => {
  it("declares its capabilities and offers exactly the matching optional services", () => {
    const { codeHost } = host("gitea");
    assert.equal(codeHost.kind, "gitea");
    assert.equal(codeHost.flavor, "gitea");
    assert.equal(codeHost.forgeId, "forge");
    assert.equal(codeHost.instance, "https://forge.example");
    assert.equal(codeHost.capabilities, GITEA_CAPABILITIES);
    assert.equal(codeHost.capabilities.mergeHeadGuard, "emulated");
    assert.equal(codeHost.labels !== undefined, codeHost.capabilities.labels);
    assert.equal(codeHost.branchSync !== undefined, codeHost.capabilities.branchSync);
    assert.equal(codeHost.mergeQueue !== undefined, codeHost.capabilities.mergeQueue);
    // Present for label provenance only: the capability (who edited a body) stays false.
    assert.equal(codeHost.capabilities.editHistory, false);
    assert.equal(typeof codeHost.editHistory?.labelAppliedBy, "function");
    assert.equal(
      typeof codeHost.threads.setResolved === "function",
      codeHost.capabilities.threadResolve,
    );
    assert.equal(
      typeof codeHost.reviews.requestReview === "function",
      codeHost.capabilities.reviewerRequest,
    );
    assert.equal(codeHost.webhooks.verify(new Uint8Array(), {}), false);
  });

  it("posts a comment as the requested identity", async () => {
    const { codeHost, transport } = host();
    transport.on("POST", `${R}/issues/7/comments`, {
      json: {
        id: 31,
        user: { login: "hail-bot" },
        body: "Done.",
        created_at: "2026-01-02T00:00:00Z",
      },
      status: 201,
    });
    const comment = await codeHost.comments.post(target, "Done.", { as: "operator" });
    assert.equal(comment.id, "31");
    assert.deepEqual(transport.requests[0]?.body, { body: "Done." });
    assert.equal(transport.requests[0]?.identity, "operator");
  });

  it("adds only missing labels and sends nothing when all are present", async () => {
    const { codeHost, transport, writes } = host();
    transport
      .on("GET", `${R}/issues/7/labels`, { json: [{ id: 1, name: "bot" }] })
      .on("POST", `${R}/issues/7/labels`, { json: [] });
    await codeHost.labels?.add(target, ["bot"]);
    assert.deepEqual(writes(), []);
    await codeHost.labels?.add(target, ["bot", "docs", "docs"]);
    assert.deepEqual(transport.requests.at(-1)?.body, { labels: ["docs"] });
  });

  it("removes labels by id and tolerates one that is already gone", async () => {
    const { codeHost, transport, writes } = host();
    transport
      .on("GET", `${R}/issues/7/labels`, {
        json: [
          { id: 1, name: "bot" },
          { id: 2, name: "docs" },
        ],
      })
      .on("DELETE", `${R}/issues/7/labels/1`, { error: new HostError("not_found", "gone", 404) })
      .on("DELETE", `${R}/issues/7/labels/2`, { json: undefined, status: 204 });
    await codeHost.labels?.remove(target, ["bot", "docs", "absent"]);
    assert.deepEqual(writes(), [`DELETE ${R}/issues/7/labels/1`, `DELETE ${R}/issues/7/labels/2`]);
  });

  it("ensures a repository label exists, settling a creation race by reading", async () => {
    const { codeHost, transport, writes } = host();
    const page = `${R}/labels?page=1&limit=50`;
    const one = { "x-total-count": "1" };
    transport.on("GET", page, { json: [{ id: 1, name: "bot" }], headers: one });
    assert.equal(await codeHost.labels?.ensure(repo, { name: "bot", color: "00aabb" }), "exists");
    assert.deepEqual(writes(), []);

    const fresh = host();
    fresh.transport
      .on("GET", page, { json: [], headers: { "x-total-count": "0" } })
      .on("POST", `${R}/labels`, { json: { id: 2, name: "bot" }, status: 201 });
    const label = { name: "bot", color: "00aabb", description: "Opt in" };
    assert.equal(await fresh.codeHost.labels?.ensure(repo, label), "created");
    assert.deepEqual(fresh.transport.requests.at(-1)?.body, { ...label, color: "#00aabb" });

    const raced = host();
    raced.transport
      .on("GET", page, { json: [], headers: { "x-total-count": "0" } })
      .on("GET", page, { json: [{ id: 2, name: "bot" }], headers: one })
      .on("POST", `${R}/labels`, { error: new HostError("validation", "exists", 422) });
    assert.equal(await raced.codeHost.labels?.ensure(repo, label), "exists");

    const failed = host();
    failed.transport
      .on("GET", page, { json: [], headers: { "x-total-count": "0" } })
      .on("POST", `${R}/labels`, { error: new HostError("validation", "bad colour", 422) });
    await assert.rejects(failed.codeHost.labels?.ensure(repo, label) ?? Promise.resolve(), invalid);
  });

  it("approves at the commit it read, and refuses when the head moved", async () => {
    const { codeHost, transport, writes } = host();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("POST", `${R}/pulls/7/reviews`, { json: { id: 1 } });
    await codeHost.reviews.approve(pr, "Looks good.", { expectedHead: HEAD });
    assert.deepEqual(transport.requests.at(-1)?.body, {
      event: "APPROVED",
      body: "Looks good.",
      commit_id: HEAD,
    });
    await assert.rejects(
      codeHost.reviews.approve(pr, "Looks good.", { expectedHead: "d".repeat(40) }),
      (err) => isHostError(err, "head_moved"),
    );
    assert.equal(writes().length, 1);
  });

  it("requests reviewers and skips an empty request", async () => {
    const { codeHost, transport, writes } = host();
    transport.on("POST", `${R}/pulls/7/requested_reviewers`, { json: [], status: 201 });
    await codeHost.reviews.requestReview?.(pr, []);
    assert.deepEqual(writes(), []);
    await codeHost.reviews.requestReview?.(pr, ["alice"]);
    assert.deepEqual(transport.requests[0]?.body, { reviewers: ["alice"] });
  });

  it("replies to and resolves a thread by its first comment id", async () => {
    const { codeHost, transport, writes } = host();
    transport
      .on("POST", `${R}/pulls/7/comments/41/replies`, { json: { id: 42 }, status: 201 })
      .on("POST", `${R}/pulls/comments/41/resolve`, { json: undefined, status: 204 })
      .on("POST", `${R}/pulls/comments/41/unresolve`, { json: undefined, status: 204 });
    await codeHost.threads.reply(pr, "41", "Fixed.");
    await codeHost.threads.setResolved?.(pr, "41", true);
    await codeHost.threads.setResolved?.(pr, "41", false);
    assert.deepEqual(writes(), [
      `POST ${R}/pulls/7/comments/41/replies`,
      `POST ${R}/pulls/comments/41/resolve`,
      `POST ${R}/pulls/comments/41/unresolve`,
    ]);
    assert.deepEqual(transport.requests[0]?.body, { body: "Fixed." });
    // An id that is not a number never reaches a URL.
    await assert.rejects(codeHost.threads.reply(pr, "41/../../merge", "x"), invalid);
    await assert.rejects(
      codeHost.threads.setResolved?.(pr, "", true) ?? Promise.resolve(),
      invalid,
    );
    assert.equal(writes().length, 3);
  });

  it("deletes a branch and treats a missing one as done", async () => {
    const { codeHost, transport } = host();
    const at = (id: string) => ({ json: { commit: { id } } });
    transport
      .on("GET", `${R}/branches/feature/widget`, at(HEAD))
      .on("GET", `${R}/branches/moved`, at("d".repeat(40)))
      .on("GET", `${R}/branches/main`, at(HEAD))
      .on("GET", `${R}/branches/gone`, { error: new HostError("not_found", "gone", 404) })
      .on("DELETE", `${R}/branches/feature/widget`, { json: undefined, status: 204 })
      .on("DELETE", `${R}/branches/gone`, { error: new HostError("not_found", "gone", 404) })
      .on("DELETE", `${R}/branches/main`, { error: new HostError("forbidden", "protected", 403) });
    await codeHost.repo.deleteBranch(repo, "feature/widget", HEAD);
    await codeHost.repo.deleteBranch(repo, "gone", HEAD);
    await assert.rejects(codeHost.repo.deleteBranch(repo, "moved", HEAD), (err) =>
      isHostError(err, "head_moved"),
    );
    await assert.rejects(codeHost.repo.deleteBranch(repo, "main", HEAD), (err) =>
      isHostError(err, "forbidden"),
    );
    await assert.rejects(codeHost.repo.deleteBranch(repo, " ", HEAD), invalid);
  });

  it("hands out git credentials for the host only, per identity", async () => {
    const { codeHost, transport } = host();
    assert.deepEqual(await codeHost.identity.gitCredentials(repo), {
      username: "hail-bot",
      password: "invented-bot-token",
    });
    assert.equal(transport.requests.length, 0);
    transport.on("GET", "/api/v1/user", { json: { login: "alice" } });
    assert.deepEqual(await codeHost.identity.gitCredentials(repo, "operator"), {
      username: "alice",
      password: "invented-op-token",
    });
    assert.equal(codeHost.repo.cloneUrl(repo).includes("invented"), false);
  });

  it("publishes Hail's own commit status", async () => {
    const { codeHost, transport } = host();
    transport.on("POST", `${R}/statuses/${HEAD}`, { json: { id: 1 }, status: 201 });
    await codeHost.statuses.publish(repo, HEAD, {
      context: "hail/gate",
      state: "success",
      description: "All gates passed",
      targetUrl: "https://forge.example/octo-org/widgets/pulls/7",
    });
    assert.deepEqual(transport.requests[0]?.body, {
      context: "hail/gate",
      state: "success",
      description: "All gates passed",
      target_url: "https://forge.example/octo-org/widgets/pulls/7",
    });
    const status = { context: "hail/gate", state: "pending" } as const;
    await assert.rejects(codeHost.statuses.publish(repo, "main", status), invalid);
    await assert.rejects(
      codeHost.statuses.publish(repo, HEAD, { ...status, context: "" }),
      invalid,
    );
  });

  it("refuses writes aimed at a repository of another forge", async () => {
    const { codeHost, transport } = host();
    const foreign = { forgeId: "other", slug: repo.slug };
    await assert.rejects(
      codeHost.comments.post({ kind: "pr", repo: foreign, number: 7 }, "x"),
      invalid,
    );
    await assert.rejects(codeHost.repo.deleteBranch(foreign, "main", HEAD), invalid);
    await assert.rejects(
      codeHost.prs.merge({ repo: foreign, number: 7 }, { method: "merge", expectedHead: HEAD }),
      invalid,
    );
    assert.equal(transport.requests.length, 0);
  });
});
