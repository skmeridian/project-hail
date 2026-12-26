import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  latestStatuses,
  policyChecksOf,
  statusCheckOf,
} from "../../../src/forge/azure-devops/checks.js";
import { actorOf, approvalsOf, changeStatusOf } from "../../../src/forge/azure-devops/mappers.js";
import { conversationCommentsOf, mergeabilityOf } from "../../../src/forge/azure-devops/mappers.js";
import {
  parseCommentId,
  prStateOf,
  reviewThreadsOf,
} from "../../../src/forge/azure-devops/mappers.js";
import { reviewsOf } from "../../../src/forge/azure-devops/mappers.js";
import { decode, pullRequestSchema, threadSchema } from "../../../src/forge/azure-devops/wire.js";
import { policyEvaluationSchema, statusSchema } from "../../../src/forge/azure-devops/wire.js";
import type { WireReviewer, WireThread } from "../../../src/forge/azure-devops/wire.js";
import { ALICE, BOB, BOT, wirePr, wireThread } from "./support.js";

const threadOf = (id: number, overrides: Record<string, unknown> = {}): WireThread =>
  decode(threadSchema, wireThread(id, overrides), "thread");

function voteThread(id: number, voterId: string, at: string): WireThread {
  return threadOf(id, {
    status: undefined,
    publishedDate: at,
    comments: [{ id: 1, content: "voted", commentType: "system" }],
    properties: {
      CodeReviewThreadType: { $type: "System.String", $value: "VoteUpdate" },
      CodeReviewVotedByTfId: { $type: "System.String", $value: voterId.toUpperCase() },
    },
  });
}

describe("azure devops mappers", () => {
  it("never uses a display name as a login", () => {
    assert.deepEqual(actorOf(ALICE, "unique-name"), { login: "alice", id: ALICE.id });
    assert.deepEqual(actorOf(ALICE, "id"), { login: ALICE.id, id: ALICE.id });
    assert.deepEqual(actorOf({ id: ALICE.id, displayName: "Alice" }, "unique-name"), {
      login: ALICE.id,
      id: ALICE.id,
    });
    assert.deepEqual(actorOf({ displayName: "alice" }, "unique-name"), { login: "" });
    assert.deepEqual(actorOf(null, "unique-name"), { login: "" });
  });

  it("maps only the active status to open", () => {
    assert.equal(prStateOf("active"), "open");
    assert.equal(prStateOf("completed"), "merged");
    assert.equal(prStateOf("abandoned"), "closed");
    assert.equal(prStateOf("notSet"), "closed");
  });

  it("reports conflicts as none only after a successful test merge", () => {
    const of = (mergeStatus: unknown) =>
      mergeabilityOf(decode(pullRequestSchema, wirePr({ mergeStatus }), "pr"));
    assert.equal(of("succeeded").conflicts, "none");
    assert.equal(of("conflicts").conflicts, "conflicting");
    assert.deepEqual(of("rejectedByPolicy"), {
      conflicts: "none",
      hostVerdict: "blocked",
      raw: "rejectedByPolicy",
    });
    for (const status of ["queued", "notSet", "failure", "somethingNew", undefined]) {
      assert.equal(of(status).conflicts, "unknown", String(status));
    }
  });

  it("maps votes to approvals without binding them to a commit", () => {
    const reviewers: WireReviewer[] = [
      { ...ALICE, vote: 10 },
      { ...BOB, vote: 5 },
      { ...BOT, vote: 0 },
      { id: "group", displayName: "Team", isContainer: true, vote: 10 },
    ];
    const threads = [
      voteThread(1, ALICE.id, "2026-03-01T12:00:00Z"),
      voteThread(2, ALICE.id, "2026-03-02T09:00:00Z"),
    ];
    const summary = approvalsOf(reviewers, threads, "2026-03-01T10:00:00Z", "unique-name");
    assert.equal(summary.state, "approved");
    assert.deepEqual(summary.approvers, [
      {
        approver: { login: "alice", id: ALICE.id },
        state: "approved",
        at: "2026-03-02T09:00:00Z",
      },
      { approver: { login: "bob", id: BOB.id }, state: "approved", at: "2026-03-01T10:00:00Z" },
    ]);
    assert.ok(summary.approvers.every((a) => a.commit === undefined));
    assert.deepEqual(
      reviewsOf(summary).map((r) => [r.id, r.state]),
      [
        ["vote-alice", "approved"],
        ["vote-bob", "approved"],
      ],
    );
  });

  it("lets one negative vote outweigh approvals and ignores declined reviewers", () => {
    const of = (reviewers: WireReviewer[]) => approvalsOf(reviewers, [], "t", "unique-name").state;
    assert.equal(
      of([
        { ...ALICE, vote: 10 },
        { ...BOB, vote: -5 },
      ]),
      "changes_requested",
    );
    assert.equal(of([{ ...ALICE, vote: -10 }]), "changes_requested");
    assert.equal(of([{ ...ALICE, vote: -10, hasDeclined: true }]), "none");
    assert.equal(of([{ ...ALICE, vote: 0, isRequired: true }]), "review_required");
    assert.equal(of([{ ...ALICE, vote: 0 }]), "none");
    assert.equal(of([]), "none");
  });

  it("treats only the documented resolved statuses as resolved", () => {
    const threads = [
      "active",
      "pending",
      "unknown",
      "somethingNew",
      "fixed",
      "wontFix",
      "closed",
      "byDesign",
    ].map((status, index) => threadOf(index + 1, { status, threadContext: { filePath: "/a.ts" } }));
    assert.deepEqual(
      reviewThreadsOf(threads, "unique-name").map((t) => t.resolved),
      [false, false, false, false, true, true, true, true],
    );
  });

  it("builds review threads from file threads and skips system, deleted and general threads", () => {
    const anchored = threadOf(10, {
      threadContext: { filePath: "/src/widget.ts", rightFileStart: { line: 5, offset: 1 } },
      comments: [
        { id: 2, parentCommentId: 1, author: ALICE, content: "Done.", commentType: "text" },
        {
          id: 1,
          parentCommentId: 0,
          author: BOB,
          content: "Rename this.",
          commentType: "text",
          publishedDate: "2026-03-01T11:00:00Z",
        },
        { id: 3, parentCommentId: 1, author: BOB, isDeleted: true, commentType: "text" },
      ],
    });
    const system = threadOf(11, {
      status: undefined,
      comments: [{ id: 1, content: "pushed", commentType: "system" }],
    });
    const deleted = threadOf(12, { isDeleted: true });
    const general = threadOf(13);
    assert.deepEqual(reviewThreadsOf([anchored, system, deleted, general], "unique-name"), [
      {
        id: "10",
        resolved: false,
        path: "src/widget.ts",
        line: 5,
        author: { login: "bob", id: BOB.id },
        body: "Rename this.",
        createdAt: "2026-03-01T11:00:00Z",
        replies: [
          {
            ...{ id: "10-2", body: "Done.", published: true },
            author: { login: "alice", id: ALICE.id },
          },
        ],
      },
    ]);
  });

  it("lists general comments oldest first and leaves out file comments and system messages", () => {
    const general = threadOf(5, {
      comments: [
        {
          id: 1,
          author: BOB,
          content: "bot:review",
          commentType: "text",
          publishedDate: "2026-03-02T00:00:00Z",
        },
        {
          id: 2,
          author: ALICE,
          content: "ok",
          commentType: "text",
          publishedDate: "2026-03-03T00:00:00Z",
        },
      ],
    });
    const earlier = threadOf(4, {
      comments: [
        {
          id: 1,
          author: ALICE,
          content: "first",
          commentType: "text",
          publishedDate: "2026-03-01T00:00:00Z",
        },
      ],
    });
    const onFile = threadOf(6, { threadContext: { filePath: "/a.ts" } });
    const system = threadOf(7, {
      comments: [
        { id: 1, content: "x", commentType: "system", publishedDate: "2026-03-01T00:00:00Z" },
      ],
    });
    const all = conversationCommentsOf([general, earlier, onFile, system], "unique-name");
    assert.deepEqual(
      all.map((c) => [c.id, c.author.login, c.body]),
      [
        ["4-1", "alice", "first"],
        ["5-1", "bob", "bot:review"],
        ["5-2", "alice", "ok"],
      ],
    );
    const recent = conversationCommentsOf(
      [general, earlier],
      "unique-name",
      "2026-03-02T00:00:00Z",
    );
    assert.deepEqual(
      recent.map((c) => c.id),
      ["5-1", "5-2"],
    );
    assert.deepEqual(parseCommentId("5-2"), { threadId: 5, commentId: 2 });
    assert.equal(parseCommentId("5"), null);
    assert.equal(parseCommentId("0-2"), null);
  });

  it("reads combined change types by their parts", () => {
    assert.equal(changeStatusOf("add"), "added");
    assert.equal(changeStatusOf("edit"), "modified");
    assert.equal(changeStatusOf("delete"), "removed");
    assert.equal(changeStatusOf("edit, rename"), "renamed");
    assert.equal(changeStatusOf("delete, sourceRename"), "removed");
    assert.equal(changeStatusOf("encoding"), "other");
  });
});

describe("azure devops checks", () => {
  const status = (state: string, name = "build", extra: Record<string, unknown> = {}) =>
    decode(statusSchema, { state, context: { name, genre: "ci" }, ...extra }, "status");

  it("counts only a succeeded status as success", () => {
    const of = (state: string) => statusCheckOf(status(state), "commit-status");
    assert.deepEqual(of("succeeded"), {
      name: "ci/build",
      status: "completed",
      conclusion: "success",
      source: "commit-status",
    });
    assert.equal(of("failed").conclusion, "failure");
    assert.equal(of("error").conclusion, "failure");
    assert.equal(of("notApplicable").conclusion, "skipped");
    assert.equal(of("pending").status, "in_progress");
    assert.equal(of("notSet").status, "queued");
    assert.equal(of("somethingNew").conclusion, "unknown");
    assert.equal(
      statusCheckOf(
        decode(statusSchema, { state: "succeeded", context: { name: "lint" } }, "s"),
        "x",
      ).name,
      "lint",
    );
  });

  it("keeps the newest posting per name so an old success cannot hide a new failure", () => {
    const old = status("succeeded", "build", { updatedDate: "2026-03-01T10:00:00Z" });
    const newer = status("failed", "build", { updatedDate: "2026-03-01T11:00:00Z" });
    const other = status("succeeded", "lint", { creationDate: "2026-03-01T09:00:00Z" });
    assert.deepEqual(
      latestStatuses([newer, old, other]).map((s) => [s.context.name, s.state]),
      [
        ["build", "failed"],
        ["lint", "succeeded"],
      ],
    );
  });

  it("maps policy evaluations and keeps same-named policies apart", () => {
    const evaluation = (statusValue: string, id: number, extra: Record<string, unknown> = {}) =>
      decode(
        policyEvaluationSchema,
        {
          status: statusValue,
          configuration: {
            id,
            isEnabled: true,
            isBlocking: true,
            type: { displayName: "Build" },
            ...extra,
          },
        },
        "policy",
      );
    const checks = policyChecksOf([
      evaluation("approved", 1, { settings: { displayName: "widgets-ci" } }),
      evaluation("rejected", 2),
      evaluation("running", 3),
      evaluation("broken", 4, { type: { displayName: "Status" }, isBlocking: false }),
      evaluation("queued", 5, { type: { displayName: "Reviewers" } }),
      evaluation("notApplicable", 6, { type: { displayName: "Comments" } }),
      evaluation("rejected", 7, { isEnabled: false, type: { displayName: "Disabled" } }),
    ]);
    assert.deepEqual(
      checks.map((c) => [c.name, c.status, c.conclusion, c.source]),
      [
        ["policy/Build/widgets-ci", "completed", "success", "policy"],
        ["policy/Build#2", "completed", "failure", "policy"],
        ["policy/Build#3", "in_progress", undefined, "policy"],
        ["policy/Status", "completed", "unknown", "policy-optional"],
        ["policy/Reviewers", "queued", undefined, "policy"],
        ["policy/Comments", "completed", "skipped", "policy"],
      ],
    );
  });
});
