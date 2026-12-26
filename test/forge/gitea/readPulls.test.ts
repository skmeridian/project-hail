import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isHostError } from "../../../src/forge/types.js";
import { toMergeability } from "../../../src/forge/gitea/mappers.js";
import { createPullReads } from "../../../src/forge/gitea/readPulls.js";
import { R, pullFixture, repo, stubContext } from "./stubTransport.js";

const pr = { repo, number: 7 };

describe("gitea pull request reads", () => {
  it("maps the documented pull request object", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7`, { json: pullFixture() });
    const pull = await createPullReads(context).get(pr);
    assert.deepEqual(pull, {
      ref: { ...pr, repo: { ...repo, id: "11" } },
      hostId: "9001",
      state: "open",
      draft: false,
      title: "Add a widget",
      body: "Adds the widget.",
      author: { login: "alice", id: "2" },
      headBranch: "feature/widget",
      headSha: "a".repeat(40),
      headIsFork: false,
      baseBranch: "main",
      labels: ["bot"],
      requestedReviewers: [{ login: "hail-bot", id: "3", isBot: true }],
      updatedAt: "2026-01-02T00:00:00Z",
      url: "https://forge.example/octo-org/widgets/pulls/7",
    });
    assert.equal(transport.requests[0]?.repo, repo);
  });

  it("reports merged state, fork heads, bots and title-prefix drafts", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7`, {
      json: pullFixture({
        state: "closed",
        merged: true,
        merged_at: "2026-01-03T00:00:00Z",
        merge_commit_sha: "C".repeat(40),
        draft: undefined,
        title: "wip: Add a widget",
        body: null,
        user: { login: "ci-bot", type: "Bot" },
        head: { ref: "feature/widget", sha: "a".repeat(40), repo_id: 12 },
      }),
    });
    const pull = await createPullReads(context).get(pr);
    assert.equal(pull.state, "merged");
    assert.equal(pull.mergeCommit, "c".repeat(40));
    assert.equal(pull.mergedAt, "2026-01-03T00:00:00Z");
    assert.equal(pull.draft, true);
    assert.equal(pull.body, "");
    assert.deepEqual(pull.author, { login: "ci-bot", isBot: true });
    assert.equal(pull.headIsFork, true);
  });

  it("takes the repository id from the base repository when there is no repo_id", async () => {
    const read = async (base: Record<string, unknown>) => {
      const { context, transport } = stubContext();
      const pull = pullFixture({ base: { ref: "main", sha: "b".repeat(40), ...base } });
      transport.on("GET", `${R}/pulls/7`, { json: pull });
      return (await createPullReads(context).get(pr)).ref;
    };
    const known = { ...pr, repo: { ...repo, id: "12" } };
    assert.deepEqual(await read({ repo: { id: 12, full_name: "octo-org/widgets" } }), known);
    assert.deepEqual(await read({}), pr);
  });

  it("treats an unreadable head repository as a fork", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7`, {
      json: pullFixture({ head: { ref: "feature/widget", sha: "a".repeat(40) } }),
    });
    assert.equal((await createPullReads(context).get(pr)).headIsFork, true);
  });

  it("throws rather than guess when the response is not a pull request", async () => {
    const reads = (json: unknown) => {
      const { context, transport } = stubContext();
      transport.on("GET", `${R}/pulls/7`, { json });
      return createPullReads(context).get(pr);
    };
    const invalid = (err: unknown): boolean => isHostError(err, "validation");
    await assert.rejects(reads(undefined), invalid);
    await assert.rejects(reads(pullFixture({ head: { ref: "x", sha: "abc" } })), invalid);
    await assert.rejects(reads(pullFixture({ state: "locked" })), invalid);
    await assert.rejects(reads(pullFixture({ user: null })), invalid);
  });

  it("refuses a repository of another forge and a slug that is not owner/name", async () => {
    const { context, transport } = stubContext();
    const reads = createPullReads(context);
    const invalid = (err: unknown): boolean => isHostError(err, "validation");
    await assert.rejects(
      reads.get({ repo: { forgeId: "other", slug: repo.slug }, number: 7 }),
      invalid,
    );
    await assert.rejects(
      reads.get({ repo: { forgeId: "forge", slug: "a/b/c" }, number: 7 }),
      invalid,
    );
    assert.equal(transport.requests.length, 0);
  });

  it("never claims a clean merge without a positive answer", () => {
    const m = (overrides: Record<string, unknown>) => toMergeability(pullFixture(overrides));
    assert.equal(m({ mergeable: true }).conflicts, "none");
    assert.equal(m({ mergeable: false }).conflicts, "conflicting");
    assert.equal(m({ mergeable: false, draft: true }).conflicts, "unknown");
    assert.equal(m({ mergeable: undefined }).conflicts, "unknown");
    assert.equal(m({ mergeable: true, state: "closed" }).conflicts, "unknown");
    assert.equal(m({ mergeable: true, merged: true }).conflicts, "unknown");
    // Gitea's detailed state wins over the boolean.
    assert.deepEqual(m({ mergeable: true, mergeable_state: "clean" }), {
      conflicts: "none",
      hostVerdict: "clean",
      raw: "mergeable=true state=clean",
    });
    assert.equal(m({ mergeable: false, mergeable_state: "dirty" }).conflicts, "conflicting");
    assert.equal(m({ mergeable: false, mergeable_state: "blocked" }).conflicts, "unknown");
    assert.equal(m({ mergeable: true, mergeable_state: "blocked" }).hostVerdict, "blocked");
    assert.equal(m({ mergeable: true, mergeable_state: "unknown" }).conflicts, "unknown");
  });

  it("reads size, files and the diff", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture({ additions: undefined }) })
      .on("GET", `${R}/pulls/7/files?page=1&limit=50`, {
        json: [
          { filename: "src/widget.ts", status: "added" },
          { filename: "src/new.ts", status: "renamed", previous_filename: "src/old.ts" },
          { filename: "docs/gone.md", status: "deleted" },
          { filename: "bin/x", status: "typechange" },
        ],
        headers: { "x-total-count": "4" },
      })
      .on("GET", `${R}/pulls/7.diff`, { text: "diff --git a/x b/x\r\n" });
    const reads = createPullReads(context);
    assert.deepEqual(await reads.size(pr), { changedFiles: 2, additions: null, deletions: 1 });
    assert.deepEqual(await reads.files(pr), [
      { path: "src/widget.ts", status: "added" },
      { path: "src/new.ts", status: "renamed", previousPath: "src/old.ts" },
      { path: "docs/gone.md", status: "removed" },
      { path: "bin/x", status: "other" },
    ]);
    assert.equal(await reads.diff(pr), "diff --git a/x b/x\r\n");
  });

  it("lists with client-side filters and maps merged onto the closed state", async () => {
    const { context, transport } = stubContext();
    const all = [
      pullFixture({ number: 9, state: "closed", merged: true }),
      pullFixture({ number: 8, state: "closed", labels: [] }),
    ];
    transport.on("GET", `${R}/pulls?state=closed&sort=recentupdate&page=1&limit=50`, {
      json: all,
      headers: { "x-total-count": "2" },
    });
    const reads = createPullReads(context);
    assert.deepEqual(
      (await reads.list(repo, { state: "merged" })).map((p) => p.ref.number),
      [9],
    );
    assert.deepEqual(
      (await reads.list(repo, { state: "closed", label: "bot" })).map((p) => p.ref.number),
      [],
    );
    transport.on("GET", `${R}/pulls?state=open&sort=recentupdate&page=1&limit=50`, {
      json: [pullFixture(), pullFixture({ number: 6, base: { ref: "release", repo_id: 11 } })],
      headers: { "x-total-count": "2" },
    });
    assert.deepEqual(
      (await reads.list(repo, { baseBranch: "main", headBranch: "feature/widget" })).map(
        (p) => p.ref.number,
      ),
      [7],
    );
  });

  it("stops paging once a whole page falls behind the cut-off", async () => {
    const { context, transport } = stubContext({ pageSize: 2 });
    const next = { link: '<x>; rel="next"' };
    transport.on("GET", `${R}/pulls?state=all&sort=recentupdate&page=1&limit=2`, {
      json: [
        pullFixture({ number: 9, updated_at: "2026-03-02T00:00:00Z" }),
        pullFixture({ number: 8, updated_at: "2026-02-01T00:00:00Z" }),
      ],
      headers: next,
    });
    // Out of order: 7 is newer than 8, which is listed before it.
    transport.on("GET", `${R}/pulls?state=all&sort=recentupdate&page=2&limit=2`, {
      json: [
        pullFixture({ number: 6, updated_at: "2026-02-01T00:00:00Z" }),
        pullFixture({ number: 7, updated_at: "2026-03-02T00:00:00Z" }),
      ],
      headers: next,
    });
    transport.on("GET", `${R}/pulls?state=all&sort=recentupdate&page=3&limit=2`, {
      json: [pullFixture({ number: 5, updated_at: "2026-02-01T00:00:00Z" })],
      headers: next,
    });
    const found = await createPullReads(context).list(repo, {
      state: "all",
      updatedSince: "2026-03-01T00:00:00Z",
    });
    assert.deepEqual(
      found.map((p) => p.ref.number),
      [9, 7],
    );
    assert.equal(transport.requests.length, 3);
    await assert.rejects(createPullReads(context).list(repo, { updatedSince: "soon" }), (err) =>
      isHostError(err, "validation"),
    );
  });

  it("fails the whole list when the forge could not load one entry", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls?state=open&sort=recentupdate&page=1&limit=50`, {
      json: [pullFixture(), null],
      headers: { "x-total-count": "2" },
    });
    await assert.rejects(createPullReads(context).list(repo), (err) =>
      isHostError(err, "truncated"),
    );
  });
});
