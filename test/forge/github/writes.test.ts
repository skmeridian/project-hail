import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ProtectedBranchRefused } from "../../../src/forge/github/types.js";
import { HostError, RateLimited, isHostError } from "../../../src/forge/types.js";
import { BASE, HEAD, MERGE, R, pr, pullJson, repo } from "./restFixtures.js";
import { setup } from "./hostSetup.js";
import { data } from "./stubTransport.js";
import type { StubTransport } from "./stubTransport.js";

const target = { kind: "pr", ...pr } as const;

const mergeState = (overrides: Record<string, unknown> = {}): ReturnType<typeof data> =>
  data({
    repository: {
      pullRequest: {
        headRefOid: HEAD,
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        isInMergeQueue: false,
        autoMergeRequest: null,
        ...overrides,
      },
    },
  });

const methods = (transport: StubTransport): string[] =>
  transport.writes.map((request) => request.method);

describe("GitHub merge", () => {
  it("sends the expected head as the guard and returns the merge commit", async () => {
    const { transport, host } = setup();
    transport.on("PUT", `${R}/pulls/7/merge`, {
      json: { merged: true, sha: MERGE, message: "ok" },
    });
    const result = await host.prs.merge(pr, { method: "squash", expectedHead: HEAD.toUpperCase() });
    assert.deepEqual(result, { mergeCommit: MERGE });
    assert.deepEqual(transport.requests[0]?.body, { sha: HEAD, merge_method: "squash" });
    assert.equal(transport.requests.length, 1);
  });

  it("sends the title and the body of the commit, and none for a rebase", async () => {
    const message = { commitTitle: "Add a widget (#7)", commitBody: "Head commit: abc" };
    for (const method of ["squash", "merge", "rebase"] as const) {
      const { transport, host } = setup();
      transport.on("PUT", `${R}/pulls/7/merge`, { json: { merged: true, sha: MERGE } });
      await host.prs.merge(pr, { method, expectedHead: HEAD, ...message });
      assert.deepEqual(transport.requests[0]?.body, {
        ...{ sha: HEAD, merge_method: method },
        ...(method === "rebase"
          ? {}
          : { commit_title: message.commitTitle, commit_message: message.commitBody }),
      });
    }
  });

  it("refuses an abbreviated expected head before any request", async () => {
    const { transport, host } = setup();
    await assert.rejects(host.prs.merge(pr, { method: "merge", expectedHead: "abc1234" }), (err) =>
      isHostError(err, "validation"),
    );
    assert.equal(transport.requests.length, 0);
  });

  it("maps GitHub's head guard refusal to head_moved", async () => {
    const { transport, host } = setup();
    transport.on("PUT", `${R}/pulls/7/merge`, new HostError("conflict", "head modified", 409));
    await assert.rejects(host.prs.merge(pr, { method: "squash", expectedHead: HEAD }), (err) =>
      isHostError(err, "head_moved"),
    );
  });

  it("classifies a refusal by reading why", async () => {
    const cases: [Record<string, unknown>, string, boolean][] = [
      [{ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "conflict", false],
      [{ mergeStateStatus: "BLOCKED" }, "not_mergeable", true],
      [{ mergeStateStatus: "UNSTABLE" }, "not_mergeable", false],
      [{ headRefOid: BASE }, "head_moved", false],
    ];
    for (const [state, kind, protection] of cases) {
      const { transport, host } = setup();
      transport
        .on("PUT", `${R}/pulls/7/merge`, new HostError("not_mergeable", "not mergeable", 405))
        .onGraphql("mergeStateStatus", () => mergeState(state));
      await assert.rejects(host.prs.merge(pr, { method: "squash", expectedHead: HEAD }), (err) => {
        assert.ok(isHostError(err, kind as "conflict"), `${kind}: got ${String(err)}`);
        assert.equal(err instanceof ProtectedBranchRefused, protection);
        return true;
      });
      assert.deepEqual(methods(transport), ["PUT"], "the merge is never sent twice");
    }
  });

  it("settles an unknown outcome by reading, never by merging again", async () => {
    const applied = setup();
    applied.transport
      .on("PUT", `${R}/pulls/7/merge`, new HostError("transient", "bad gateway", 502))
      .on("GET", `${R}/pulls/7`, {
        json: pullJson({ state: "closed", merged_at: "2026-01-03T00:00:00Z" }),
      });
    // It is merged; which commit that made, the read does not say.
    assert.deepEqual(
      await applied.host.prs.merge(pr, { method: "squash", expectedHead: HEAD }),
      {},
    );
    assert.deepEqual(methods(applied.transport), ["PUT"]);

    const notApplied = setup();
    notApplied.transport
      .on("PUT", `${R}/pulls/7/merge`, new HostError("transient", "bad gateway", 502))
      .on("GET", `${R}/pulls/7`, { json: pullJson() });
    await assert.rejects(
      notApplied.host.prs.merge(pr, { method: "squash", expectedHead: HEAD }),
      (err) => isHostError(err, "transient"),
    );
    assert.deepEqual(methods(notApplied.transport), ["PUT"]);
  });

  it("keeps an unknown outcome unknown when the read after it fails", async () => {
    const reset = new Date("2026-01-03T00:00:00Z");
    for (const failed of [
      new RateLimited("slow down", "secondary", reset),
      new HostError("rate_limited", "slow down", 429),
      new HostError("forbidden", "forbidden", 403),
      new HostError("not_found", "not found", 404),
      new HostError("validation", "not understood", 422),
      new HostError("transient", "bad gateway", 502),
      new TypeError("unreadable"),
    ]) {
      const { transport, host } = setup();
      const lost = new HostError("transient", "no answer in time");
      transport.on("PUT", `${R}/pulls/7/merge`, lost).on("GET", `${R}/pulls/7`, () => {
        throw failed;
      });
      await assert.rejects(
        host.prs.merge(pr, { method: "squash", expectedHead: HEAD }),
        (err) => err === lost,
        String(failed),
      );
      assert.deepEqual(methods(transport), ["PUT"]);
    }
  });

  it("reads nothing after a merge that GitHub confirmed", async () => {
    const { transport, host } = setup();
    transport.on("PUT", `${R}/pulls/7/merge`, { json: { merged: true, sha: MERGE } });
    const options = { method: "squash", expectedHead: HEAD, deleteBranch: true } as const;
    assert.deepEqual(await host.prs.merge(pr, options), { mergeCommit: MERGE });
    assert.equal(transport.requests.length, 1);
  });
});

describe("GitHub pull request writes", () => {
  it("creates and updates through the documented bodies", async () => {
    const { transport, host } = setup();
    transport
      .on("POST", `${R}/pulls`, { status: 201, json: pullJson() })
      .on("PATCH", `${R}/pulls/7`, { json: pullJson() });
    const input = {
      head: "feature/widget",
      base: "main",
      title: "Add a widget",
      body: "",
      draft: true,
    };
    assert.equal((await host.prs.create(repo, input)).ref.number, 7);
    assert.deepEqual(transport.requests[0]?.body, input);
    await host.prs.update(pr, { body: "new", baseBranch: "release" });
    assert.deepEqual(transport.requests[1]?.body, { body: "new", base: "release" });
    await host.prs.update(pr, {});
    assert.equal(transport.requests.length, 2);
  });

  it("changes the draft flag only when it differs", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullJson() })
      .onGraphql("convertPullRequestToDraft", (variables) => {
        assert.deepEqual(variables, { id: "PR_node7" });
        return data({ convertPullRequestToDraft: { pullRequest: { isDraft: true } } });
      });
    await host.prs.setDraft(pr, false);
    assert.equal(transport.writes.length, 0);
    await host.prs.setDraft(pr, true);
    assert.equal(transport.writes.length, 1);
  });
});

describe("GitHub comments, labels and reviews: writes", () => {
  it("posts a comment as the requested identity", async () => {
    const { transport, host } = setup();
    transport.on("POST", `${R}/issues/7/comments`, {
      status: 201,
      json: {
        id: 9100,
        user: { login: "hail-bot[bot]", type: "Bot" },
        body: "A notice.",
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      },
    });
    const comment = await host.comments.post(target, "A notice.", { as: "operator" });
    assert.equal(comment.id, "9100");
    assert.deepEqual(comment.lastEditor, comment.author);
    assert.deepEqual(transport.requests[0]?.body, { body: "A notice." });
    assert.equal(transport.requests[0]?.identity, "operator");
  });

  it("adds labels in one call and removes them idempotently", async () => {
    const { transport, host } = setup();
    transport
      .on("POST", `${R}/issues/7/labels`, { json: [] })
      .on("DELETE", `${R}/issues/7/labels/needs%20work`, { json: [] })
      .on("DELETE", `${R}/issues/7/labels/absent`, new HostError("not_found", "no label", 404))
      .on("DELETE", `${R}/issues/7/labels/boom`, new HostError("transient", "bad gateway", 502));
    await host.labels.add(target, ["ready", "docs"]);
    assert.deepEqual(transport.requests[0]?.body, { labels: ["ready", "docs"] });
    await host.labels.add(target, []);
    await host.labels.remove(target, ["needs work", "absent"]);
    assert.equal(transport.requests.length, 3);
    await assert.rejects(host.labels.remove(target, ["boom"]), (err) =>
      isHostError(err, "transient"),
    );
  });

  it("ensures a label exists, surviving a lost creation race", async () => {
    const exists = setup();
    exists.transport.on("GET", `${R}/labels/bot`, { json: { name: "bot" } });
    assert.equal(
      await exists.host.labels.ensure(repo, { name: "bot", color: "#0e8a16" }),
      "exists",
    );
    assert.equal(exists.transport.writes.length, 0);

    const created = setup();
    created.transport
      .on("GET", `${R}/labels/bot`, new HostError("not_found", "no label", 404))
      .on("POST", `${R}/labels`, { status: 201, json: { name: "bot" } });
    assert.equal(
      await created.host.labels.ensure(repo, { name: "bot", color: "#0e8a16" }),
      "created",
    );
    assert.deepEqual(created.transport.writes[0]?.body, { name: "bot", color: "0e8a16" });

    const raced = setup();
    raced.transport
      .on("GET", `${R}/labels/bot`, (_request, call) =>
        call === 1 ? new HostError("not_found", "no label", 404) : { json: { name: "bot" } },
      )
      .on("POST", `${R}/labels`, new HostError("validation", "already exists", 422));
    assert.equal(await raced.host.labels.ensure(repo, { name: "bot", color: "0e8a16" }), "exists");
  });

  it("approves a named commit and refuses when the head differs", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", `${R}/pulls/7`, { json: pullJson() })
      .on("POST", `${R}/pulls/7/reviews`, { json: { id: 1 } });
    await host.reviews.approve(pr, "Looks right.", { expectedHead: HEAD });
    assert.deepEqual(transport.writes[0]?.body, {
      event: "APPROVE",
      body: "Looks right.",
      commit_id: HEAD,
    });
    await assert.rejects(host.reviews.approve(pr, "ok", { expectedHead: BASE }), (err) =>
      isHostError(err, "head_moved"),
    );
    assert.equal(transport.writes.length, 1);
  });

  it("offers reviewer requests only for a user account", async () => {
    assert.equal(setup("app").host.reviews.requestReview, undefined);
    assert.equal(setup("app").host.capabilities.reviewerRequest, false);
    const { transport, host } = setup("user");
    assert.equal(host.capabilities.reviewerRequest, true);
    transport.on("POST", `${R}/pulls/7/requested_reviewers`, { status: 201, json: pullJson() });
    await host.reviews.requestReview?.(pr, ["bob"]);
    assert.deepEqual(transport.requests[0]?.body, { reviewers: ["bob"] });
  });

  it("deletes a branch only at the expected commit, idempotently, and reports a refusal", async () => {
    const tipIs = (tip: string | null | HostError, error: object = { type: "UNPROCESSABLE" }) => {
      const made = setup();
      made.transport
        .onGraphql("repository(owner", () => ({ json: { data: { repository: { id: "R_1" } } } }))
        .onGraphql("updateRefs", () => ({
          json: { data: null, errors: [error] },
        }))
        .on(
          "GET",
          `${R}/git/ref/heads/feature/widget`,
          tip === null
            ? new HostError("not_found", "no ref", 404)
            : tip instanceof HostError
              ? tip
              : { json: { ref: "refs/heads/feature/widget", object: { sha: tip } } },
        );
      return made;
    };
    const gone = tipIs(null);
    await gone.host.repo.deleteBranch(repo, "feature/widget", HEAD);
    const sent = gone.transport.writes.map(
      ({ body }) => (body as { variables: unknown }).variables,
    );
    const name = "refs/heads/feature/widget";
    assert.deepEqual(sent, [{ repo: "R_1", name, expected: HEAD, zero: "0".repeat(40) }]);

    await assert.rejects(tipIs(BASE).host.repo.deleteBranch(repo, "feature/widget", HEAD), (err) =>
      isHostError(err, "head_moved"),
    );
    await assert.rejects(
      tipIs(HEAD).host.repo.deleteBranch(repo, "feature/widget", HEAD),
      (err) => {
        assert.ok(err instanceof ProtectedBranchRefused);
        assert.equal(err.kind, "protected_branch");
        return true;
      },
    );
    // Without a type nobody knows whether the branch was deleted: its tip says so, or it stays unknown.
    const untyped = { message: "was not at the expected commit" };
    await tipIs(null, untyped).host.repo.deleteBranch(repo, "feature/widget", HEAD);
    for (const [tip, kind] of [
      [BASE, "head_moved"],
      [HEAD, "transient"],
      [new HostError("forbidden", "no", 403), "transient"],
    ] as const) {
      const { host } = tipIs(tip, untyped);
      await assert.rejects(host.repo.deleteBranch(repo, "feature/widget", HEAD), (err) =>
        isHostError(err, kind),
      );
    }
    const short = setup();
    await assert.rejects(short.host.repo.deleteBranch(repo, "feature/widget", "abc"), (err) =>
      isHostError(err, "validation"),
    );
    assert.deepEqual(short.transport.requests, []);
  });
});
