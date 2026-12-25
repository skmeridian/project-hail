import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, isHostError } from "../../../src/forge/types.js";
import { createGiteaReads } from "../../../src/forge/gitea/reads.js";
import { R, repo, stubContext } from "./stubTransport.js";

const target = { kind: "pr", repo, number: 7 } as const;
const HEAD = "a".repeat(40);
const invalid = (err: unknown): boolean => isHostError(err, "validation");

describe("gitea comment and label reads", () => {
  it("lists comments oldest first and passes the since filter", async () => {
    const { context, transport } = stubContext();
    const since = "2026-01-01T00:00:00Z";
    transport.on("GET", `${R}/issues/7/comments?since=2026-01-01T00%3A00%3A00Z`, {
      json: [
        { id: 12, user: { login: "bob" }, body: "second", created_at: "2026-01-03T00:00:00Z" },
        {
          id: 11,
          user: { login: "alice", is_bot: false },
          body: null,
          created_at: "2026-01-02T00:00:00Z",
          updated_at: "2026-01-02T01:00:00Z",
        },
      ],
    });
    assert.deepEqual(await createGiteaReads(context).comments.list(target, { since }), [
      {
        id: "11",
        author: { login: "alice", isBot: false },
        body: "",
        createdAt: "2026-01-02T00:00:00Z",
        updatedAt: "2026-01-02T01:00:00Z",
      },
      { id: "12", author: { login: "bob" }, body: "second", createdAt: "2026-01-03T00:00:00Z" },
    ]);
  });

  it("returns null for a comment that is gone, and throws for any other failure", async () => {
    const { context, transport } = stubContext();
    const comments = createGiteaReads(context).comments;
    transport
      .on("GET", `${R}/issues/comments/11`, { json: undefined, status: 204 })
      .on("GET", `${R}/issues/comments/12`, { error: new HostError("not_found", "gone", 404) })
      .on("GET", `${R}/issues/comments/13`, { error: new HostError("transient", "down", 502) });
    assert.equal(await comments.get(repo, "11"), null);
    assert.equal(await comments.get(repo, "12"), null);
    await assert.rejects(comments.get(repo, "13"), (err) => isHostError(err, "transient"));
    // An id that is not a number never reaches a URL.
    assert.equal(await comments.get(repo, "../../pulls/7"), null);
    assert.equal(transport.requests.length, 3);
  });

  it("reads label names fresh from the forge", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/issues/7/labels`, {
      json: [{ id: 1, name: "bot" }, { name: "docs" }],
    });
    assert.deepEqual(await createGiteaReads(context).labels.list(target), ["bot", "docs"]);
    transport.on("GET", `${R}/issues/8/labels`, { json: [{ id: 1 }] });
    await assert.rejects(createGiteaReads(context).labels.list({ ...target, number: 8 }), invalid);
  });
});

describe("gitea checks", () => {
  it("keeps the newest status per context and never reads an unknown state as success", async () => {
    const { context, transport } = stubContext();
    const status = (id: number, name: string, state: string, extra: object = {}): object => ({
      id,
      context: name,
      status: state,
      updated_at: "2026-01-02T00:00:00Z",
      ...extra,
    });
    transport.on("GET", `${R}/commits/${HEAD}/statuses?page=1&limit=50`, {
      json: [
        status(5, "ci/build", "success", { target_url: "/octo-org/widgets/actions/runs/3" }),
        status(2, "ci/build", "failure"),
        status(3, "ci/lint", "pending", { target_url: "https://ci.example/3" }),
        status(4, "ci/e2e", "running"),
        status(6, "ci/err", "error"),
        status(7, "ci/warn", "warning"),
        status(8, "ci/skip", "skipped"),
        status(9, "ci/new", "blocked"),
        status(1, "ci/old", "success"),
        status(10, "ci/old", "failure"),
      ],
      headers: { "x-total-count": "10" },
    });
    transport.on("GET", `${R}/commits/${HEAD}/status?page=1&limit=1`, { json: {} });
    const runs = await createGiteaReads(context).checks.atCommit(repo, HEAD.toUpperCase());
    const completedAt = "2026-01-02T00:00:00Z";
    const source = "commit-status";
    assert.deepEqual(runs, [
      {
        name: "ci/build",
        source,
        url: "https://forge.example/octo-org/widgets/actions/runs/3",
        status: "completed",
        conclusion: "success",
        completedAt,
      },
      { name: "ci/e2e", source, status: "in_progress" },
      { name: "ci/err", source, status: "completed", conclusion: "failure", completedAt },
      { name: "ci/lint", source, url: "https://ci.example/3", status: "queued" },
      { name: "ci/new", source, status: "completed", conclusion: "unknown", completedAt },
      { name: "ci/old", source, status: "completed", conclusion: "failure", completedAt },
      { name: "ci/skip", source, status: "completed", conclusion: "skipped", completedAt },
      { name: "ci/warn", source, status: "completed", conclusion: "neutral", completedAt },
    ]);
  });

  it("refuses a ref that is not a full commit id", async () => {
    const { context, transport } = stubContext();
    await assert.rejects(createGiteaReads(context).checks.atCommit(repo, "main"), invalid);
    assert.equal(transport.requests.length, 0);
  });
});

describe("gitea repository and identity reads", () => {
  it("reads the default branch and a branch head", async () => {
    const { context, transport } = stubContext();
    const reads = createGiteaReads(context).repo;
    transport
      .on("GET", R, { json: { default_branch: "main" } })
      .on("GET", `${R}/branches/feature/wid%20get`, { json: { name: "x", commit: { id: HEAD } } })
      .on("GET", `${R}/branches/gone`, { error: new HostError("not_found", "no branch", 404) })
      .on("GET", `${R}/branches/odd`, { json: { name: "odd", commit: { id: "short" } } });
    assert.equal(await reads.defaultBranch(repo), "main");
    assert.equal(await reads.branchHead(repo, "feature/wid get"), HEAD);
    assert.equal(await reads.branchHead(repo, "gone"), null);
    await assert.rejects(reads.branchHead(repo, "odd"), invalid);
  });

  it("builds URLs from the configured base, including a sub-path, with no credentials", () => {
    const { context } = stubContext({ baseUrl: "https://forge.example/git/" });
    const reads = createGiteaReads(context).repo;
    const root = "https://forge.example/git/octo-org/widgets";
    assert.equal(reads.cloneUrl(repo), `${root}.git`);
    assert.equal(reads.prHeadRefspec({ repo, number: 7 }), "refs/pull/7/head");
    assert.equal(reads.webUrl(target), `${root}/pulls/7`);
    assert.equal(reads.webUrl({ kind: "issue", repo, number: 3 }), `${root}/issues/3`);
    assert.equal(reads.webUrl({ kind: "commit", repo, sha: HEAD }), `${root}/commit/${HEAD}`);
    assert.equal(reads.webUrl({ kind: "repo", repo }), root);
  });

  it("identifies the bot regardless of case and asks the forge who it is", async () => {
    const { context, transport } = stubContext({ botLogin: "Hail-Bot" });
    const identity = createGiteaReads(context).identity;
    transport.on("GET", "/api/v1/user", { json: { login: "hail-bot", is_bot: true } });
    assert.deepEqual(await identity.whoami("operator"), { login: "hail-bot", isBot: true });
    assert.equal(transport.requests[0]?.identity, "operator");
    assert.equal(identity.isSelf("HAIL-BOT"), true);
    assert.equal(identity.isSelf("alice"), false);
    assert.equal(identity.isBotAccount({ login: "ci", isBot: true }), true);
    assert.equal(identity.isBotAccount({ login: "hail-bot" }), true);
    assert.equal(identity.isBotAccount({ login: "alice" }), false);
    assert.deepEqual(await identity.rateBudget(), []);
  });

  it("decides a bot account by its id once the bot's id is known", async () => {
    const { context, transport } = stubContext({ botLogin: "hail-bot" });
    const identity = createGiteaReads(context).identity;
    transport.on("GET", "/api/v1/user", { json: { id: 13, login: "hail-bot" } });
    // Before the id is known the login is all there is to compare.
    assert.equal(identity.isBotAccount({ login: "hail-bot", id: "99" }), true);
    await identity.whoami();
    // Another account that took over the bot's old login is not the bot; the bot renamed still is.
    assert.equal(identity.isBotAccount({ login: "hail-bot", id: "99" }), false);
    assert.equal(identity.isBotAccount({ login: "renamed", id: "13" }), true);
    assert.equal(identity.isBotAccount({ login: "hail-bot" }), true);
  });
});
