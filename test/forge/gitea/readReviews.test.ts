import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isHostError } from "../../../src/forge/types.js";
import type { Review } from "../../../src/forge/types.js";
import { createReviewReads, createThreadReads } from "../../../src/forge/gitea/readReviews.js";
import { summariseApprovals } from "../../../src/forge/gitea/readReviews.js";
import { R, repo, stubContext } from "./stubTransport.js";

const pr = { repo, number: 7 };
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const one = { "x-total-count": "1" };

const reviewWire = (id: number, login: string, state: string, extra: object = {}): object => ({
  id,
  user: { login },
  state,
  body: "",
  commit_id: HEAD,
  submitted_at: `2026-01-0${String(id)}T00:00:00Z`,
  comments_count: 0,
  ...extra,
});

const review = (id: number, login: string, state: Review["state"], commit = HEAD): Review => ({
  id: String(id),
  author: { login },
  state,
  body: "",
  commit,
  submittedAt: `2026-01-0${String(id)}T00:00:00Z`,
});

describe("gitea review reads", () => {
  it("maps review states and leaves review requests out", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7/reviews?page=1&limit=50`, {
      json: [
        reviewWire(1, "alice", "APPROVED"),
        reviewWire(2, "bob", "REQUEST_CHANGES", { commit_id: "" }),
        reviewWire(3, "carol", "COMMENT"),
        reviewWire(4, "dave", "REQUEST_REVIEW"),
        reviewWire(5, "erin", "PENDING"),
        reviewWire(6, "alice", "APPROVED", { dismissed: true }),
      ],
      headers: { "x-total-count": "6" },
    });
    const reviews = await createReviewReads(context).list(pr);
    assert.deepEqual(
      reviews.map((r) => [r.author.login, r.state, r.commit]),
      [
        ["alice", "approved", HEAD],
        ["bob", "changes_requested", undefined],
        ["carol", "commented", HEAD],
        ["erin", "pending", HEAD],
        ["alice", "dismissed", HEAD],
      ],
    );
  });

  it("refuses to infer a verdict from an unknown review state", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7/reviews?page=1&limit=50`, {
      json: [reviewWire(1, "alice", "LGTM")],
      headers: one,
    });
    await assert.rejects(createReviewReads(context).approvals(pr), (err) =>
      isHostError(err, "validation"),
    );
  });

  it("summarises each reviewer's newest verdict with the commit it applied to", () => {
    const summary = summariseApprovals([
      review(3, "alice", "approved"),
      review(1, "alice", "changes_requested", OLD),
      review(2, "bob", "approved", OLD),
      review(4, "bob", "commented"),
    ]);
    assert.equal(summary.state, "approved");
    assert.deepEqual(
      summary.approvers.map((a) => [a.approver.login, a.state, a.commit]),
      [
        ["bob", "approved", OLD],
        ["alice", "approved", HEAD],
      ],
    );
  });

  it("lets one request for changes outweigh approvals, and a dismissal clear a position", () => {
    const blocked = summariseApprovals([
      review(1, "alice", "approved"),
      review(2, "bob", "changes_requested"),
    ]);
    assert.equal(blocked.state, "changes_requested");
    const dismissed = summariseApprovals([
      review(1, "alice", "approved"),
      review(2, "Alice", "dismissed"),
    ]);
    assert.deepEqual(dismissed, { state: "none", approvers: [] });
    assert.equal(summariseApprovals([review(1, "alice", "pending")]).state, "none");
  });
});

describe("gitea review threads", () => {
  const comment = (id: number, extra: object = {}): object => ({
    id,
    user: { login: "bob" },
    body: `comment ${String(id)}`,
    path: "src/widget.ts",
    position: 12,
    pull_request_review_id: 1,
    created_at: `2026-01-01T00:00:0${String(id)}Z`,
    resolver: null,
    ...extra,
  });

  it("groups comments on one file and line into a thread, oldest first", async () => {
    const { context, transport } = stubContext();
    transport
      .on("GET", `${R}/pulls/7/reviews?page=1&limit=50`, {
        json: [
          reviewWire(1, "bob", "REQUEST_CHANGES", { comments_count: 2 }),
          reviewWire(2, "alice", "COMMENT", { comments_count: 1 }),
          reviewWire(3, "carol", "APPROVED"),
          reviewWire(4, "erin", "PENDING", { comments_count: 1 }),
        ],
        headers: { "x-total-count": "4" },
      })
      .on("GET", `${R}/pulls/7/reviews/1/comments`, {
        json: [comment(1), comment(2, { path: "README.md", position: 0, original_position: 3 })],
      })
      .on("GET", `${R}/pulls/7/reviews/2/comments`, {
        json: [comment(3, { user: { login: "alice" }, pull_request_review_id: 2 })],
      })
      .on("GET", `${R}/pulls/7/reviews/4/comments`, {
        json: [comment(4, { user: { login: "erin" }, pull_request_review_id: 4 })],
      });
    const threads = await createThreadReads(context).list(pr);
    assert.deepEqual(threads, [
      {
        id: "1",
        resolved: false,
        path: "src/widget.ts",
        line: 12,
        author: { login: "bob" },
        body: "comment 1",
        createdAt: "2026-01-01T00:00:01Z",
        reviewId: "1",
        reviewCommit: HEAD,
        replies: [
          {
            ...{ id: "3", createdAt: "2026-01-01T00:00:03Z" },
            ...{ author: { login: "alice" }, body: "comment 3", published: true },
          },
          {
            ...{ id: "4", createdAt: "2026-01-01T00:00:04Z" },
            ...{ author: { login: "erin" }, body: "comment 4", published: false },
          },
        ],
      },
      {
        id: "2",
        resolved: false,
        path: "README.md",
        line: 3,
        author: { login: "bob" },
        body: "comment 2",
        createdAt: "2026-01-01T00:00:02Z",
        reviewId: "1",
        reviewCommit: HEAD,
        replies: [],
      },
    ]);
    // The review without comments costs no request.
    assert.equal(transport.calls().includes(`GET ${R}/pulls/7/reviews/3/comments`), false);
  });

  it("counts a thread as resolved only when every comment in it is", async () => {
    const resolver = { login: "alice" };
    const list = async (comments: object[]) => {
      const { context, transport } = stubContext();
      transport
        .on("GET", `${R}/pulls/7/reviews?page=1&limit=50`, {
          json: [reviewWire(1, "bob", "COMMENT", { comments_count: undefined })],
          headers: one,
        })
        .on("GET", `${R}/pulls/7/reviews/1/comments`, { json: comments });
      return createThreadReads(context).list(pr);
    };
    const [both] = await list([comment(1, { resolver }), comment(2, { resolver })]);
    assert.deepEqual([both?.resolved, both?.resolvedBy], [true, { login: "alice" }]);
    const other = comment(2, { resolver: { login: "bob" } });
    const [mixed] = await list([comment(1, { resolver }), other]);
    assert.deepEqual([mixed?.resolved, mixed?.resolvedBy], [true, null], "no single person");
    assert.equal((await list([comment(1, { resolver }), comment(2)]))[0]?.resolved, false);
    assert.equal((await list([comment(1, { resolver: {} })]))[0]?.resolved, false);
  });

  it("fails the whole list when one review's comments cannot be read", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/pulls/7/reviews?page=1&limit=50`, {
      json: [reviewWire(1, "bob", "COMMENT", { comments_count: 1 })],
      headers: one,
    });
    await assert.rejects(createThreadReads(context).list(pr), (err) => isHostError(err));
  });
});
