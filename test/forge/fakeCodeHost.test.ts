import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited, commandAuthors, isHostError } from "../../src/forge/types.js";
import type { NormalisedEvent } from "../../src/forge/types.js";
import { FAKE_WEBHOOK_HEADER, FakeCodeHost } from "../fakes/fakeCodeHost.js";

describe("FakeCodeHost failure injection", () => {
  it("works out closing issue references from pull request body words", async () => {
    const host = new FakeCodeHost();
    const pull = host.addPr({ body: "Closes #7 and fixes #9; mentions #11." });
    assert.deepEqual(await host.prs.closes?.(pull.ref), [
      { repo: "octo-org/widgets", number: 7 },
      { repo: "octo-org/widgets", number: 9 },
    ]);
    assert.deepEqual(
      host.callsTo("prs.closes").map((call) => call.op),
      ["prs.closes"],
    );
    assert.deepEqual(host.writes(), []);
  });

  it("fails the chosen operation the stated number of times, then answers again", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    host.fail("prs.get", "transient", { times: 2 });
    await assert.rejects(host.prs.get(pr.ref), (err) => isHostError(err, "transient"));
    await assert.rejects(host.prs.get(pr.ref), (err) => isHostError(err, "transient"));
    assert.equal((await host.prs.get(pr.ref)).headSha, pr.headSha);
  });

  it("makes every read unreadable while writes still work, and the reverse", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    const target = { kind: "pr", ...pr.ref } as const;
    host.fail("reads", "forbidden");
    await assert.rejects(host.need("labels").list(target), (err) => isHostError(err, "forbidden"));
    await assert.rejects(host.threads.list(pr.ref), (err) => isHostError(err, "forbidden"));
    await host.comments.post(target, "still posts");
    host.clearFailures();
    host.fail("writes", "forbidden");
    await assert.rejects(host.comments.post(target, "refused"), HostError);
    assert.deepEqual(
      (await host.comments.list(target)).map((entry) => entry.body),
      ["still posts"],
    );
  });

  it("rate limits with the given reset time and scope", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    const resetAt = new Date("2026-03-01T00:00:00Z");
    host.rateLimit("*", resetAt, { times: 1, scope: "secondary" });
    await assert.rejects(host.prs.get(pr.ref), (err) => {
      assert.ok(err instanceof RateLimited);
      assert.equal(err.scope, "secondary");
      assert.equal(err.resetAt.getTime(), resetAt.getTime());
      return true;
    });
  });

  it("turns every failure into a rejected promise, never a synchronous throw", () => {
    const host = new FakeCodeHost();
    const missing = { repo: host.repoRef("octo-org/nothing"), number: 1 };
    const pending = [host.prs.get(missing), host.checks.atCommit(missing.repo, "a".repeat(40))];
    return Promise.allSettled(pending).then((results) => {
      assert.deepEqual(
        results.map((result) => result.status),
        ["rejected", "rejected"],
      );
    });
  });
});

describe("FakeCodeHost call log", () => {
  it("records calls in order, marks injected failures, and ignores seeding", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ labels: ["bot"] });
    const target = { kind: "pr", ...pr.ref } as const;
    host.addComment(target, "alice", "seeded");
    host.fail("comments.post", "transient", { times: 1 });
    await host.prs.get(pr.ref);
    await assert.rejects(host.comments.post(target, "one"));
    await host.comments.post(target, "two");
    assert.deepEqual(
      host.calls.map((call) => [call.op, call.failed]),
      [
        ["prs.get", false],
        ["comments.post", true],
        ["comments.post", false],
      ],
    );
    assert.equal(host.writes().length, 2);
    assert.deepEqual(host.callsTo("comments.post").at(-1)?.args.slice(1), ["two", undefined]);
    assert.deepEqual(
      host.peekComments(target).map((entry) => entry.body),
      ["seeded", "two"],
    );
    host.clearCalls();
    assert.equal(host.calls.length, 0);
  });

  it("returns copies, so a caller cannot change forge state through a result", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ labels: ["bot"] });
    const read = await host.prs.get(pr.ref);
    (read.labels as string[]).push("smuggled");
    assert.deepEqual((await host.prs.get(pr.ref)).labels, ["bot"]);
  });
});

describe("FakeCodeHost forge behaviour", () => {
  it("moves the head on a push, so a merge decided on the old head is refused", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    const head = host.pushHead(pr.ref);
    assert.notEqual(head, pr.headSha);
    assert.equal(await host.repo.branchHead(pr.ref.repo, pr.headBranch), head);
    await assert.rejects(
      host.prs.merge(pr.ref, { method: "merge", expectedHead: pr.headSha }),
      (err) => isHostError(err, "head_moved"),
    );
    const merged = await host.prs.merge(pr.ref, {
      method: "merge",
      expectedHead: head,
      deleteBranch: true,
    });
    assert.equal(host.peekPr(pr.ref).mergeCommit, merged.mergeCommit);
    assert.equal(await host.repo.branchHead(pr.ref.repo, pr.baseBranch), merged.mergeCommit);
    assert.equal(await host.repo.branchHead(pr.ref.repo, pr.headBranch), null);
  });

  it("refuses an account that approves a pull request it opened", async () => {
    const host = new FakeCodeHost();
    const repo = host.addRepo();
    const head = "a".repeat(40);
    host.setBranch(repo, "feature/own", head);
    const own = await host.prs.create(repo, {
      head: "feature/own",
      base: "main",
      title: "Own",
      body: "Text",
    });
    await assert.rejects(host.reviews.approve(own.ref, "ok", { expectedHead: head }), (err) =>
      isHostError(err, "validation"),
    );
    assert.equal((await host.reviews.approvals(own.ref)).approvers.length, 0);
    const other = host.addPr();
    await host.reviews.approve(other.ref, "ok", { expectedHead: other.headSha });
    const summary = await host.reviews.approvals(other.ref);
    assert.equal(summary.state, "approved");
    assert.equal(summary.approvers[0]?.approver.login, "hail-bot[bot]");
  });

  it("treats a branch that is already gone as deleted", async () => {
    const host = new FakeCodeHost();
    const repo = host.addRepo();
    const head = "a".repeat(40);
    host.setBranch(repo, "feature/widget", head);
    await host.repo.deleteBranch(repo, "feature/widget", head);
    assert.equal(await host.repo.branchHead(repo, "feature/widget"), null);
    await host.repo.deleteBranch(repo, "feature/widget", head);
    const moved = "b".repeat(40);
    host.setBranch(repo, "feature/moved", moved);
    await assert.rejects(host.repo.deleteBranch(repo, "feature/moved", head), (err) =>
      isHostError(err, "head_moved"),
    );
    assert.equal(await host.repo.branchHead(repo, "feature/moved"), moved);
  });

  it("refuses to merge a draft or a policy block as not_mergeable, and a conflict as conflict", async () => {
    const host = new FakeCodeHost();
    const draft = host.addPr({ draft: true });
    const conflicted = host.addPr();
    const blocked = host.addPr();
    host.setMergeability(conflicted.ref, { conflicts: "conflicting" });
    host.blockMerge(blocked.ref, "a required check is missing");
    for (const [pr, kind] of [
      [draft, "not_mergeable"],
      [conflicted, "conflict"],
      [blocked, "not_mergeable"],
    ] as const) {
      await assert.rejects(
        host.prs.merge(pr.ref, { method: "squash", expectedHead: pr.headSha }),
        (err) => isHostError(err, kind),
      );
      assert.equal(host.peekPr(pr.ref).state, "open");
    }
  });

  it("derives approvals from each reviewer's latest review and binds them to a commit", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    host.requireReview(pr.ref);
    assert.equal((await host.reviews.approvals(pr.ref)).state, "review_required");
    host.addReview(pr.ref, { author: "bob", state: "changes_requested" });
    host.addReview(pr.ref, { author: "carol", state: "approved" });
    assert.equal((await host.reviews.approvals(pr.ref)).state, "changes_requested");
    host.addReview(pr.ref, { author: "bob", state: "commented" });
    host.addReview(pr.ref, { author: "bob", state: "approved" });
    const summary = await host.reviews.approvals(pr.ref);
    assert.equal(summary.state, "approved");
    assert.deepEqual(
      summary.approvers.map((entry) => [entry.approver.login, entry.state, entry.commit]),
      [
        ["bob", "approved", pr.headSha],
        ["carol", "approved", pr.headSha],
      ],
    );
    host.addReview(pr.ref, { author: "bob", state: "dismissed" });
    host.addReview(pr.ref, { author: "carol", state: "dismissed" });
    assert.equal((await host.reviews.approvals(pr.ref)).state, "review_required");
  });

  it("keeps one result per check name and reports nothing for an unknown commit", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    host.setCheck(pr.ref.repo, pr.headSha, { name: "ci", status: "in_progress" });
    host.setCheck(pr.ref.repo, pr.headSha, {
      name: "ci",
      status: "completed",
      conclusion: "failure",
    });
    assert.deepEqual(await host.checks.atCommit(pr.ref.repo, pr.headSha), [
      { headSha: pr.headSha, name: "ci", status: "completed", conclusion: "failure" },
    ]);
    assert.deepEqual(await host.checks.atCommit(pr.ref.repo, host.pushHead(pr.ref)), []);
  });

  it("tracks who last edited the body and when a label was added", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ author: "alice" });
    const target = { kind: "pr", ...pr.ref } as const;
    assert.equal((await host.editHistory?.lastEditors(target))?.body?.login, "alice");
    host.editPr(pr.ref, { body: "edited by someone else" }, "mallory");
    assert.equal((await host.editHistory?.lastEditors(target))?.body?.login, "mallory");
    await host.prs.update(pr.ref, { body: "restored" });
    const editor = (await host.editHistory?.lastEditors(target))?.body;
    assert.equal(host.identity.isSelf(editor?.login ?? ""), true);
    assert.equal(await host.editHistory?.labelAddedAt(target, "bot"), null);
    await host.labels?.add(target, ["bot"]);
    assert.equal(typeof (await host.editHistory?.labelAddedAt(target, "bot")), "string");
  });

  it("says who applied a label that is on the pull request now", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ author: "alice", labels: ["seeded"] });
    const target = { kind: "pr", ...pr.ref } as const;
    const appliedBy = async (label: string) =>
      (await host.editHistory?.labelAppliedBy?.(target, label)) ?? null;
    assert.equal(await appliedBy("bot"), null);
    assert.deepEqual((await appliedBy("seeded"))?.actor, { login: "alice", id: "id:alice" });

    host.editPr(pr.ref, { labels: ["seeded", "bot"] }, "mallory");
    const grant = await appliedBy("bot");
    assert.equal(grant?.actor.login, "mallory");
    assert.equal(grant?.actor.id, "id:mallory");
    assert.equal(typeof grant?.at, "string");

    // Removed and put back through the API: now the bot applied it.
    host.editPr(pr.ref, { labels: ["seeded"] }, "mallory");
    assert.equal(await appliedBy("bot"), null);
    await host.labels?.add(target, ["bot"]);
    assert.equal(host.identity.isSelf((await appliedBy("bot"))?.actor.login ?? ""), true);
    await host.labels?.remove(target, ["bot"]);
    assert.equal(await appliedBy("bot"), null);
  });

  it("reports the body's last editor on the pull request, or nothing without edit history", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ author: "alice" });
    assert.equal(pr.bodyLastEditor, null, "nobody edited: the author's text stands");
    host.editPr(pr.ref, { body: "Spec: changed by someone else" }, "mallory");
    assert.equal((await host.prs.get(pr.ref)).bodyLastEditor?.login, "mallory");
    const [listed] = await host.prs.list(pr.ref.repo);
    assert.equal(listed?.bodyLastEditor?.login, "mallory");

    const plain = new FakeCodeHost({ capabilities: { editHistory: false } });
    const other = plain.addPr();
    plain.editPr(other.ref, { body: "edited" }, "mallory");
    assert.equal("bodyLastEditor" in (await plain.prs.get(other.ref)), false);
  });

  it("stops an edited or minimized comment from counting as a command", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    const target = { kind: "pr", ...pr.ref } as const;
    const command = host.addComment(target, "alice", "bot:fix");
    const logins = async (): Promise<string[] | null> => {
      const [comment] = await host.comments.list(target);
      assert.ok(comment !== undefined);
      return commandAuthors(comment)?.map((actor) => actor.login) ?? null;
    };
    assert.deepEqual(await logins(), ["alice"]);
    host.editComment(target, command.id, { body: "bot:fix now", editor: "mallory" });
    assert.deepEqual(await logins(), ["alice", "mallory"]);
    host.editComment(target, command.id, { minimized: true });
    assert.equal(await logins(), null);

    const plain = new FakeCodeHost({ capabilities: { editHistory: false } });
    const other = plain.addPr();
    const otherTarget = { kind: "pr", ...other.ref } as const;
    const seeded = plain.addComment(otherTarget, "alice", "bot:fix");
    plain.editComment(otherTarget, seeded.id, { body: "bot:review", editor: "mallory" });
    const [edited] = await plain.comments.list(otherTarget);
    assert.ok(edited !== undefined);
    assert.equal(commandAuthors(edited), null, "an edit by an unnamed editor fails closed");
  });

  it("reports draft state and queue membership with mergeability", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr({ draft: true });
    host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
    assert.deepEqual(await host.prs.mergeability(pr.ref), {
      draft: true,
      inMergeQueue: false,
      conflicts: "none",
      hostVerdict: "clean",
    });
    await host.need("mergeQueue").enqueue(pr.ref, pr.headSha);
    assert.equal((await host.prs.mergeability(pr.ref)).inMergeQueue, true);
    assert.equal((await host.prs.get(pr.ref)).inMergeQueue, undefined, "as on GitHub");
    const says = new FakeCodeHost({ pullSaysQueued: true });
    const other = says.addPr();
    says.enableMergeQueue(other.ref.repo, other.baseBranch);
    assert.equal((await says.prs.get(other.ref)).inMergeQueue, false);
    await says.need("mergeQueue").enqueue(other.ref, other.headSha);
    assert.equal((await says.prs.get(other.ref)).inMergeQueue, true);
  });

  it("posts as the operator identity when asked", async () => {
    const host = new FakeCodeHost({ operatorLogin: "olivia" });
    const pr = host.addPr();
    const comment = await host.comments.post({ kind: "pr", ...pr.ref }, "hello", {
      as: "operator",
    });
    assert.equal(comment.author.login, "olivia");
    assert.equal(host.identity.isSelf("HAIL-BOT"), true);
    assert.equal(host.identity.isSelf("olivia"), false);
  });

  it("answers graph questions only from seeded commits", async () => {
    const host = new FakeCodeHost();
    const pr = host.addPr();
    const repo = pr.ref.repo;
    const first = host.pushHead(pr.ref);
    const second = host.pushHead(pr.ref);
    assert.equal(await host.graph?.isAncestor(repo, first, second), true);
    assert.equal(await host.graph?.isAncestor(repo, second, first), false);
    await assert.rejects(host.need("graph").behindBy(repo, "main", pr.headBranch), (err) =>
      isHostError(err, "not_found"),
    );
    host.setComparison(repo, "main", pr.headBranch, { behindBy: 3 });
    assert.equal((await host.graph?.behindBy(repo, "main", pr.headBranch))?.behindBy, 3);
  });

  it("verifies and parses its own webhook requests", () => {
    const host = new FakeCodeHost();
    const event: NormalisedEvent = {
      deliveryId: "delivery-1",
      event: "pull_request",
      action: "opened",
      kind: "pr.opened",
      repo: host.repoRef(),
      threadKey: "octo-org/widgets#7",
      concurrencyKey: "octo-org/widgets#7",
      dedupeKey: "octo-org/widgets#7:pr.opened",
      payload: { pr: 7 },
    };
    const good = host.webhookRequest(event);
    assert.equal(host.webhooks.verify(good.rawBody, good.headers), true);
    assert.deepEqual(host.webhooks.parse(good.rawBody, good.headers), event);
    const twice = { [FAKE_WEBHOOK_HEADER]: "fake-webhook-secret, fake-webhook-secret" };
    assert.equal(host.webhooks.verify(good.rawBody, twice), false, "a repeated header is refused");
    const forged = host.webhookRequest(event, { authentic: false });
    assert.equal(host.webhooks.verify(forged.rawBody, forged.headers), false);
    assert.throws(
      () => host.webhooks.parse(new TextEncoder().encode("{"), good.headers),
      (err) => isHostError(err, "validation"),
    );
  });
});
