import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited, isHostError } from "../../../src/forge/types.js";
import { createBranchSync, createPullWrites } from "../../../src/forge/gitea/writePulls.js";
import { draftTitle } from "../../../src/forge/gitea/writePulls.js";
import { R, pullFixture, repo, stubContext } from "./stubTransport.js";

const pr = { repo, number: 7 };
const HEAD = "a".repeat(40);
const OTHER = "d".repeat(40);
const MERGED = "c".repeat(40);
const merged = pullFixture({ state: "closed", merged: true, merge_commit_sha: MERGED });
const moved = pullFixture({ head: { ref: "feature/widget", sha: OTHER, repo_id: 11 } });
const posts = (calls: string[]): string[] => calls.filter((call) => !call.startsWith("GET"));

describe("gitea merge", () => {
  it("merges at the expected head and confirms the result by reading", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("GET", `${R}/pulls/7`, { json: merged })
      .on("POST", `${R}/pulls/7/merge`, { json: undefined });
    const result = await createPullWrites(context).merge(pr, {
      method: "squash",
      expectedHead: HEAD.toUpperCase(),
      deleteBranch: true,
    });
    assert.deepEqual(result, { mergeCommit: MERGED });
    assert.deepEqual(transport.calls(), [
      `GET ${R}/pulls/7`,
      `POST ${R}/pulls/7/merge`,
      `GET ${R}/pulls/7`,
    ]);
    // Forgejo's reference spells the merge style key `Do`.
    assert.deepEqual(transport.requests[1]?.body, {
      Do: "squash",
      head_commit_id: HEAD,
      delete_branch_after_merge: true,
    });
  });

  it("sends the key Gitea's reference names when the flavor is gitea", async () => {
    const { context, transport } = stubContext({ flavor: "gitea" });
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("GET", `${R}/pulls/7`, { json: merged })
      .on("POST", `${R}/pulls/7/merge`, { json: undefined });
    await createPullWrites(context).merge(pr, { method: "rebase", expectedHead: HEAD });
    assert.deepEqual(transport.requests[1]?.body, { do: "rebase", head_commit_id: HEAD });
  });

  it("refuses without calling merge when the head is not the expected commit", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7`, { json: moved });
    await assert.rejects(
      createPullWrites(context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => isHostError(err, "head_moved"),
    );
    assert.deepEqual(posts(transport.calls()), []);
  });

  it("refuses an expected head that is not a commit id, a closed pull request, and a foreign repo", async () => {
    const { context, transport } = stubContext();
    const writes = createPullWrites(context);
    await assert.rejects(writes.merge(pr, { method: "merge", expectedHead: "main" }), (err) =>
      isHostError(err, "validation"),
    );
    assert.equal(transport.requests.length, 0);
    transport.on("GET", `${R}/pulls/7`, { json: pullFixture({ state: "closed" }) });
    await assert.rejects(writes.merge(pr, { method: "merge", expectedHead: HEAD }), (err) =>
      isHostError(err, "not_mergeable"),
    );
    assert.deepEqual(posts(transport.calls()), []);
  });

  it("refuses a pull request that is already merged, without sending a second merge", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7`, { json: merged });
    const writes = createPullWrites(context);
    await assert.rejects(writes.merge(pr, { method: "merge", expectedHead: HEAD }), (err) =>
      isHostError(err, "not_mergeable"),
    );
    await assert.rejects(writes.merge(pr, { method: "merge", expectedHead: OTHER }), (err) =>
      isHostError(err, "head_moved"),
    );
    assert.deepEqual(posts(transport.calls()), []);
  });

  it("settles a failed merge call by reading: merged after all", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("GET", `${R}/pulls/7`, { json: merged })
      .on("POST", `${R}/pulls/7/merge`, { error: new HostError("transient", "cut off", 502) });
    const result = await createPullWrites(context).merge(pr, {
      method: "merge",
      expectedHead: HEAD,
    });
    assert.deepEqual(result, { mergeCommit: MERGED });
    assert.equal(posts(transport.calls()).length, 1);
  });

  it("settles a failed merge call by reading: the head moved", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("GET", `${R}/pulls/7`, { json: moved })
      .on("POST", `${R}/pulls/7/merge`, { error: new HostError("conflict", "refused", 409) });
    await assert.rejects(
      createPullWrites(context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => isHostError(err, "head_moved"),
    );
  });

  it("reports a documented refusal as not mergeable and keeps other failures as they are", async () => {
    for (const status of [405, 409]) {
      const { context, transport } = stubContext();
      transport
        .on("GET", `${R}/pulls/7`, { json: pullFixture() })
        .on("POST", `${R}/pulls/7/merge`, { error: new HostError("validation", "no", status) });
      await assert.rejects(
        createPullWrites(context).merge(pr, { method: "merge", expectedHead: HEAD }),
        (err) => isHostError(err, "not_mergeable") && err.status === status,
      );
    }
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("POST", `${R}/pulls/7/merge`, { error: new HostError("forbidden", "no", 403) });
    await assert.rejects(
      createPullWrites(context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => isHostError(err, "forbidden"),
    );
  });

  it("never reports success for a merge it could not confirm", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("POST", `${R}/pulls/7/merge`, { json: undefined });
    // The call succeeded but the pull request still reads as open.
    await assert.rejects(
      createPullWrites(context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => isHostError(err, "transient"),
    );

    const second = stubContext();
    second.transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("GET", `${R}/pulls/7`, {
        json: { ...merged, head: { ref: "feature/widget", sha: OTHER, repo_id: 11 } },
      })
      .on("POST", `${R}/pulls/7/merge`, { json: undefined });
    await assert.rejects(
      createPullWrites(second.context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => isHostError(err, "head_moved"),
    );
  });

  it("passes a rate limit through untouched and surfaces the original error when the re-read fails", async () => {
    const limited = new RateLimited("slow down", "secondary", new Date("2026-01-01T00:01:00Z"));
    const first = stubContext();
    first.transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("POST", `${R}/pulls/7/merge`, { error: limited });
    await assert.rejects(
      createPullWrites(first.context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => err === limited,
    );
    assert.equal(first.transport.requests.length, 2);

    const original = new HostError("transient", "cut off", 502);
    const second = stubContext();
    second.transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("GET", `${R}/pulls/7`, { error: new HostError("transient", "still down", 503) })
      .on("POST", `${R}/pulls/7/merge`, { error: original });
    await assert.rejects(
      createPullWrites(second.context).merge(pr, { method: "merge", expectedHead: HEAD }),
      (err) => err === original,
    );
  });
});

describe("gitea pull request writes", () => {
  it("rewrites titles for drafts without stacking or losing text", () => {
    assert.equal(draftTitle("Add a widget", true), "WIP: Add a widget");
    assert.equal(draftTitle("[wip] Add a widget", true), "[wip] Add a widget");
    assert.equal(draftTitle("WIP: Add a widget", false), "Add a widget");
    assert.equal(draftTitle("  [WIP] wip: Add a widget", false), "Add a widget");
    assert.equal(draftTitle("Add a WIP: widget", false), "Add a WIP: widget");
  });

  it("creates a pull request, marking a draft through the title", async () => {
    const { context, transport } = stubContext();
    transport.on("POST", `${R}/pulls`, { json: pullFixture({ draft: true }), status: 201 });
    const input = { head: "feature/widget", base: "main", title: "Add a widget", body: "text" };
    const pull = await createPullWrites(context).create(repo, { ...input, draft: true });
    assert.equal(pull.draft, true);
    assert.deepEqual(transport.requests[0]?.body, { ...input, title: "WIP: Add a widget" });
  });

  it("updates only the fields given and sends nothing for an empty patch", async () => {
    const { context, transport } = stubContext();
    transport.on("PATCH", `${R}/pulls/7`, { json: pullFixture(), status: 201 });
    const writes = createPullWrites(context);
    await writes.update(pr, {});
    assert.equal(transport.requests.length, 0);
    await writes.update(pr, { body: "", baseBranch: "release" });
    assert.deepEqual(transport.requests[0]?.body, { body: "", base: "release" });
  });

  it("sets and clears a draft idempotently", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("PATCH", `${R}/pulls/7`, { json: pullFixture(), status: 201 });
    const writes = createPullWrites(context);
    await writes.setDraft(pr, false);
    assert.deepEqual(posts(transport.calls()), []);
    await writes.setDraft(pr, true);
    assert.deepEqual(transport.requests.at(-1)?.body, { title: "WIP: Add a widget" });

    const drafted = stubContext();
    drafted.transport
      .on("GET", `${R}/pulls/7`, {
        json: pullFixture({ draft: true, title: "Draft: Add a widget" }),
      })
      .on("PATCH", `${R}/pulls/7`, { json: pullFixture(), status: 201 });
    // A prefix configured on the instance that the adapter does not know: say so, do not guess.
    await assert.rejects(createPullWrites(drafted.context).setDraft(pr, false), (err) =>
      isHostError(err, "unsupported"),
    );
    assert.deepEqual(posts(drafted.transport.calls()), []);
  });

  it("updates a branch by merge only from the expected head", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullFixture() })
      .on("POST", `${R}/pulls/7/update?style=merge`, { json: undefined });
    const sync = createBranchSync(context);
    await sync.updateFromBase(pr, HEAD);
    assert.deepEqual(posts(transport.calls()), [`POST ${R}/pulls/7/update?style=merge`]);
    await assert.rejects(sync.updateFromBase(pr, OTHER), (err) => isHostError(err, "head_moved"));
    assert.equal(posts(transport.calls()).length, 1);
  });
});
