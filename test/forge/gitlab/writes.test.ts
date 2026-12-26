import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGitLabApi } from "../../../src/forge/gitlab/api.js";
import { hasDraftPrefix, titleForDraft } from "../../../src/forge/gitlab/draft.js";
import * as writes from "../../../src/forge/gitlab/writes.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import { MR, PROJECT, SHA_A, SHA_B, mergeRequest, note, pr, repo, user } from "./fixtures.js";
import { StubTransport, ok } from "./stubTransport.js";

const kind = (expected: string) => (err: unknown) =>
  err instanceof HostError && err.kind === expected;
const apiOver = (transport: StubTransport): ReturnType<typeof createGitLabApi> =>
  createGitLabApi({ transport, instance: "https://gitlab.example", forgeId: "gl" });
const target = { kind: "pr", ...pr } as const;
const sent = (transport: StubTransport, method: string): unknown[] =>
  transport.requests.filter((r) => r.method === method).map((r) => r.body);

describe("gitlab draft titles", () => {
  it("adds one prefix and removes every form of it, idempotently", () => {
    assert.equal(titleForDraft("Add a widget", true), "Draft: Add a widget");
    assert.equal(titleForDraft("Draft: Add a widget", true), "Draft: Add a widget");
    assert.equal(titleForDraft("[Draft] Add a widget", true), "[Draft] Add a widget");
    for (const title of ["Draft: Add", "[Draft] Add", "(Draft) Add", "draft: Draft: Add", "Add"]) {
      assert.equal(titleForDraft(title, false), "Add");
    }
    assert.equal(hasDraftPrefix("Drafting the plan"), false);
    assert.equal(titleForDraft("Drafting the plan", false), "Drafting the plan");
  });
});

describe("gitlab merge", () => {
  const merge = (transport: StubTransport, method: "squash" | "merge" | "rebase" = "merge") =>
    writes.gitlabPullRequestWrites(apiOver(transport)).merge(pr, {
      method,
      expectedHead: SHA_A,
      deleteBranch: true,
    });

  it("always sends the expected head as sha", async () => {
    const merged = mergeRequest({ state: "merged", merge_commit_sha: SHA_B });
    const transport = new StubTransport().on("PUT", `${MR}/merge`, ok(merged));
    assert.deepEqual(await merge(transport, "squash"), { mergeCommit: SHA_B });
    assert.deepEqual(transport.requests[0]?.body, {
      sha: SHA_A,
      squash: true,
      should_remove_source_branch: true,
    });
    transport.on("PUT", `${MR}/merge`, ok(mergeRequest({ state: "merged" })));
    assert.deepEqual(await merge(transport), {});
  });

  it("maps the documented refusals", async () => {
    const cases = [
      [409, "head_moved"],
      [405, "not_mergeable"],
      [422, "not_mergeable"],
      [401, "forbidden"],
      [404, "not_found"],
    ] as const;
    for (const [status, expected] of cases) {
      const thrown = new HostError(status === 404 ? "not_found" : "validation", "raw", status);
      const transport = new StubTransport().on("PUT", `${MR}/merge`, thrown);
      await assert.rejects(merge(transport), kind(expected));
    }
  });

  it("lets rate limits and transient failures through untouched", async () => {
    const limited = new RateLimited("later", "primary", new Date(0));
    const a = new StubTransport().on("PUT", `${MR}/merge`, limited);
    await assert.rejects(merge(a), (err) => err === limited);
    const b = new StubTransport().on("PUT", `${MR}/merge`, new HostError("transient", "502", 502));
    await assert.rejects(merge(b), kind("transient"));
  });

  it("refuses a rebase merge and a head that is not a commit id, without calling GitLab", async () => {
    const transport = new StubTransport();
    await assert.rejects(merge(transport, "rebase"), kind("unsupported"));
    const prs = writes.gitlabPullRequestWrites(apiOver(transport));
    await assert.rejects(prs.merge(pr, { method: "merge", expectedHead: "" }), kind("validation"));
    assert.equal(transport.requests.length, 0);
  });
});

describe("gitlab merge request writes", () => {
  it("creates a merge request, as a draft through the title", async () => {
    const path = `${PROJECT}/merge_requests`;
    const transport = new StubTransport().on("POST", path, ok(mergeRequest({ draft: true })));
    const prs = writes.gitlabPullRequestWrites(apiOver(transport));
    const input = { head: "feature/widget", base: "main", title: "Add a widget", body: "text" };
    assert.equal((await prs.create(repo, { ...input, draft: true })).draft, true);
    assert.deepEqual(transport.requests[0]?.body, {
      source_branch: "feature/widget",
      target_branch: "main",
      title: "Draft: Add a widget",
      description: "text",
    });
  });

  it("updates only the given fields and skips an empty patch", async () => {
    const transport = new StubTransport().on("PUT", MR, ok(mergeRequest()));
    const prs = writes.gitlabPullRequestWrites(apiOver(transport));
    await prs.update(pr, {});
    assert.equal(transport.requests.length, 0);
    await prs.update(pr, { body: "new", baseBranch: "release" });
    assert.deepEqual(transport.requests[0]?.body, { description: "new", target_branch: "release" });
  });

  it("changes the draft state only when it differs", async () => {
    const transport = new StubTransport()
      .on("GET", MR, ok(mergeRequest({ title: "Draft: Add a widget" })))
      .on("PUT", MR, ok(mergeRequest()));
    const prs = writes.gitlabPullRequestWrites(apiOver(transport));
    await prs.setDraft(pr, true);
    assert.deepEqual(sent(transport, "PUT"), []);
    await prs.setDraft(pr, false);
    assert.deepEqual(sent(transport, "PUT"), [{ title: "Add a widget" }]);
  });
});

describe("gitlab comments, labels and branches", () => {
  it("posts a note as the asked identity", async () => {
    const transport = new StubTransport().on("POST", `${MR}/notes`, ok(note(9, { body: "hello" })));
    const posted = await writes
      .gitlabCommentWrites(apiOver(transport))
      .post(target, "hello", { as: "operator" });
    assert.equal(posted.id, "9");
    assert.deepEqual(transport.requests[0]?.body, { body: "hello" });
    assert.equal(transport.requests[0]?.identity, "operator");
  });

  it("adds and removes labels without touching the others", async () => {
    const transport = new StubTransport()
      .on("GET", MR, ok(mergeRequest({ labels: ["bot", "x"] })))
      .on("PUT", MR, ok(mergeRequest()));
    const labels = writes.gitlabLabels(apiOver(transport));
    assert.deepEqual(await labels.list(target), ["bot", "x"]);
    await labels.add(target, ["bot", "needs review"]);
    await labels.remove(target, ["x"]);
    await labels.add(target, []);
    assert.deepEqual(sent(transport, "PUT"), [
      { add_labels: "bot,needs review" },
      { remove_labels: "x" },
    ]);
    await assert.rejects(labels.add(target, ["a,b"]), kind("validation"));
  });

  it("ensures a label exists, surviving a creation race", async () => {
    const one = `${PROJECT}/labels/bot`;
    const missing = new HostError("not_found", "404", 404);
    const transport = new StubTransport().on("GET", one, ok({ id: 1, name: "bot" }));
    const labels = writes.gitlabLabels(apiOver(transport));
    assert.equal(await labels.ensure(repo, { name: "bot", color: "0366d6" }), "exists");

    transport.on("GET", one, missing).on("POST", `${PROJECT}/labels`, ok({ id: 2 }, {}, 201));
    assert.equal(
      await labels.ensure(repo, { name: "bot", color: "0366d6", description: "opt in" }),
      "created",
    );
    assert.deepEqual(sent(transport, "POST"), [
      { name: "bot", color: "#0366d6", description: "opt in" },
    ]);

    transport.on("POST", `${PROJECT}/labels`, new HostError("conflict", "exists", 409));
    assert.equal(await labels.ensure(repo, { name: "bot", color: "#0366d6" }), "exists");
    transport.on("POST", `${PROJECT}/labels`, new HostError("forbidden", "no", 403));
    await assert.rejects(labels.ensure(repo, { name: "bot", color: "#0366d6" }), kind("forbidden"));
  });

  it("deletes a branch and treats a missing one as done", async () => {
    const path = `${PROJECT}/repository/branches/feature%2Fwidget`;
    const at = "a".repeat(40);
    let tip: string | null = at;
    const transport = new StubTransport().on("DELETE", path, ok(undefined, {}, 204));
    const meta = writes.gitlabBranchDelete(apiOver(transport), {
      branchHead: () => Promise.resolve(tip),
    });
    await meta.deleteBranch(repo, "feature/widget", at);
    tip = "d".repeat(40);
    await assert.rejects(meta.deleteBranch(repo, "feature/widget", at), kind("head_moved"));
    tip = null;
    await meta.deleteBranch(repo, "feature/widget", at);
    assert.equal(transport.requests.length, 1);
    tip = at;
    transport.on("DELETE", path, new HostError("not_found", "404", 404));
    await meta.deleteBranch(repo, "feature/widget", at);
    transport.on("DELETE", path, new HostError("forbidden", "protected", 403));
    await assert.rejects(meta.deleteBranch(repo, "feature/widget", at), kind("forbidden"));
  });
});

describe("gitlab approvals and threads", () => {
  const service = (transport: StubTransport): writes.ReviewWrites => {
    const api = apiOver(transport);
    return writes.gitlabReviewWrites(api, writes.gitlabCommentWrites(api));
  };

  it("approves at the expected head and posts the body", async () => {
    const transport = new StubTransport()
      .on("GET", `${MR}/approvals`, ok({ user_has_approved: false }))
      .on("POST", `${MR}/approve`, ok({}, {}, 201))
      .on("POST", `${MR}/notes`, ok(note(1)));
    await service(transport).approve(pr, "Looks right.", { expectedHead: SHA_A });
    assert.deepEqual(sent(transport, "POST"), [{ sha: SHA_A }, { body: "Looks right." }]);
  });

  it("does not approve twice", async () => {
    const transport = new StubTransport().on(
      "GET",
      `${MR}/approvals`,
      ok({ user_has_approved: true }),
    );
    await service(transport).approve(pr, "", { expectedHead: SHA_A });
    assert.equal(transport.requests.length, 1);
  });

  it("reports a moved head and fails closed when the state is unreadable", async () => {
    const transport = new StubTransport()
      .on("GET", `${MR}/approvals`, ok({ user_has_approved: false }))
      .on("POST", `${MR}/approve`, new HostError("conflict", "sha", 409));
    await assert.rejects(
      service(transport).approve(pr, "", { expectedHead: SHA_A }),
      kind("head_moved"),
    );
    const broken = new StubTransport().on(
      "GET",
      `${MR}/approvals`,
      new HostError("transient", "", 502),
    );
    await assert.rejects(
      service(broken).approve(pr, "", { expectedHead: SHA_A }),
      kind("transient"),
    );
    assert.equal(broken.requests.length, 1);
  });

  it("adds reviewers to the existing ones by exact username", async () => {
    const transport = new StubTransport()
      .on("GET", MR, ok(mergeRequest({ reviewers: [user("carol", { id: 5 })] })))
      .on(
        "GET",
        "/api/v4/users",
        ok([user("hail-bot-extra", { id: 8 }), user("Hail-Bot", { id: 7 })]),
      )
      .on("PUT", MR, ok(mergeRequest()));
    await service(transport).requestReview?.(pr, ["hail-bot"]);
    assert.deepEqual(sent(transport, "PUT"), [{ reviewer_ids: [5, 7] }]);

    transport.on("GET", "/api/v4/users", ok([]));
    await assert.rejects(
      async () => service(transport).requestReview?.(pr, ["nobody"]),
      kind("not_found"),
    );
    transport.on("GET", "/api/v4/users", ok([user("carol", { id: 5 })]));
    await service(transport).requestReview?.(pr, ["carol"]);
    assert.equal(sent(transport, "PUT").length, 1);
  });

  it("replies to and resolves a discussion, validating its id", async () => {
    const id = "6a9c1750b37d513a43987b574953fceb50b03ce7";
    const transport = new StubTransport()
      .on("POST", `${MR}/discussions/${id}/notes`, ok(note(3), {}, 201))
      .on("PUT", `${MR}/discussions/${id}`, ok({}));
    const threads = writes.gitlabThreadWrites(apiOver(transport));
    await threads.reply(pr, id, "Fixed in the next commit.");
    await threads.setResolved(pr, id, true);
    await threads.setResolved(pr, id, false);
    assert.deepEqual(
      transport.requests.map((r) => r.body),
      [{ body: "Fixed in the next commit." }, { resolved: true }, { resolved: false }],
    );
    await assert.rejects(threads.reply(pr, "../../notes", "x"), kind("validation"));
  });
});
