import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isHostError } from "../../../src/forge/types.js";
import { HEAD, page, pr } from "./restFixtures.js";
import { setup } from "./hostSetup.js";
import { data } from "./stubTransport.js";

const comment = (login: string, body: string, state = "SUBMITTED"): unknown => ({
  author: { __typename: "User", login },
  body,
  createdAt: "2026-01-02T00:00:00Z",
  state,
  pullRequestReview: { fullDatabaseId: "4242", databaseId: 4242, commit: { oid: HEAD } },
});

const thread = (id: string, comments: unknown, extra: Record<string, unknown> = {}): unknown => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "src/widget.ts",
  line: 3,
  originalLine: 3,
  comments,
  ...extra,
});

const threadsReply = (nodes: unknown[], cursor: string | null = null): ReturnType<typeof data> =>
  data({ repository: { pullRequest: { reviewThreads: page(nodes, cursor) } } });

describe("GitHub review threads", () => {
  it("lists every thread across pages with replies and their visibility", async () => {
    const { transport, host } = setup();
    transport.onGraphql("reviewThreads", (variables) =>
      variables["after"] === null
        ? threadsReply(
            [
              thread(
                "T1",
                page([
                  comment("bob", "Please rename."),
                  { ...(comment("hail-bot", "Done.", "PENDING") as object), id: "C7" },
                ]),
              ),
            ],
            "c1",
          )
        : threadsReply([
            thread("T2", page([comment("bob", "Typo.")]), {
              isResolved: true,
              resolvedBy: { login: "carol", databaseId: 7 },
              isOutdated: true,
              line: null,
              originalLine: 9,
            }),
          ]),
    );
    assert.deepEqual(await host.threads.list(pr), [
      {
        id: "T1",
        resolved: false,
        outdated: false,
        path: "src/widget.ts",
        line: 3,
        author: { login: "bob", isBot: false },
        body: "Please rename.",
        createdAt: "2026-01-02T00:00:00Z",
        reviewId: "4242",
        reviewCommit: HEAD,
        replies: [
          {
            ...{ id: "C7", createdAt: "2026-01-02T00:00:00Z" },
            ...{ author: { login: "hail-bot", isBot: false }, body: "Done.", published: false },
          },
        ],
      },
      {
        id: "T2",
        resolved: true,
        resolvedBy: { login: "carol", id: "7", isBot: false },
        outdated: true,
        path: "src/widget.ts",
        line: 9,
        author: { login: "bob", isBot: false },
        body: "Typo.",
        createdAt: "2026-01-02T00:00:00Z",
        reviewId: "4242",
        reviewCommit: HEAD,
        replies: [],
      },
    ]);
  });

  it("says that GitHub names nobody who resolved a thread, as with an app", async () => {
    const { transport, host } = setup();
    const resolved = thread("T1", page([comment("bob", "Typo.")]), {
      ...{ isResolved: true, resolvedBy: null },
    });
    transport.onGraphql("reviewThreads", () => threadsReply([resolved]));
    assert.equal((await host.threads.list(pr))[0]?.resolvedBy, null);
  });

  it("says who changed a comment last, also when that account is gone, and what is hidden", async () => {
    const { transport, host } = setup();
    const changed = (lastEditedAt: string | null, editor: unknown) => ({
      ...(comment("bob", "Text.") as object),
      ...{ lastEditedAt, editor },
    });
    const at = "2026-01-03T00:00:00Z";
    const carol = { __typename: "User", login: "carol", databaseId: 7 };
    const hidden = { ...changed(null, null), isMinimized: true };
    const comments = [changed(at, carol), changed(at, null), changed(null, null), hidden];
    transport.onGraphql("lastEditedAt editor {", () =>
      threadsReply([thread("T1", page(comments))]),
    );
    const [only] = await host.threads.list(pr);
    assert.deepEqual(
      [only, ...(only?.replies ?? [])].map((text) => [
        text?.edited,
        text?.lastEditor?.id,
        text?.minimized,
      ]),
      [
        [true, "7", undefined],
        [true, undefined, undefined],
        [false, undefined, undefined],
        [false, undefined, true],
      ],
    );
  });

  it("reads a long thread's comments to the end", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("reviewThreads", () =>
        threadsReply([thread("T1", page([comment("bob", "one")], "more"))]),
      )
      .onGraphql("on PullRequestReviewThread", (variables) => {
        assert.equal(variables["id"], "T1");
        return data({
          node: {
            comments:
              variables["after"] === null
                ? page([comment("bob", "one")], "c2")
                : page([comment("alice", "two")]),
          },
        });
      });
    const [only] = await host.threads.list(pr);
    assert.deepEqual(
      only?.replies.map((reply) => reply.body),
      ["two"],
    );
  });

  it("answers not-found for a missing pull request", async () => {
    const { transport, host } = setup();
    transport.onGraphql("reviewThreads", () => data({ repository: { pullRequest: null } }));
    await assert.rejects(host.threads.list(pr), (err) => isHostError(err, "not_found"));
  });

  it("replies and confirms the reply is published", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("viewerDidAuthor", () => data({ node: { comments: page([]) } }))
      .onGraphql("addPullRequestReviewThreadReply", (variables) => {
        assert.deepEqual(variables, { thread: "T1", body: "Renamed." });
        return data({ addPullRequestReviewThreadReply: { comment: { id: "C1" } } });
      })
      .onGraphql("on PullRequestReviewComment", () =>
        data({
          node: { state: "SUBMITTED", pullRequestReview: { id: "RV1", state: "COMMENTED" } },
        }),
      );
    await host.threads.reply(pr, "T1", "Renamed.");
    assert.equal(transport.writes.length, 1);
  });

  it("submits a pending review that swallowed the reply, then confirms", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("viewerDidAuthor", () => data({ node: { comments: page([]) } }))
      .onGraphql("addPullRequestReviewThreadReply", () =>
        data({ addPullRequestReviewThreadReply: { comment: { id: "C1" } } }),
      )
      .onGraphql("on PullRequestReviewComment", (_variables, call) =>
        data({
          node: {
            state: call === 1 ? "PENDING" : "SUBMITTED",
            pullRequestReview: { id: "RV1", state: call === 1 ? "PENDING" : "COMMENTED" },
          },
        }),
      )
      .onGraphql("submitPullRequestReview", (variables) => {
        assert.deepEqual(variables, { review: "RV1" });
        return data({ submitPullRequestReview: { pullRequestReview: { state: "COMMENTED" } } });
      });
    await host.threads.reply(pr, "T1", "Renamed.");
    assert.equal(transport.writes.length, 2);
  });

  it("publishes the reply that an earlier call left pending, and writes no second one", async () => {
    const { transport, host } = setup();
    const own = (id: string, body: string, state = "PENDING", viewerDidAuthor = true) => ({
      ...{ id, body, state, viewerDidAuthor },
    });
    transport
      .onGraphql("viewerDidAuthor", (variables) => {
        assert.deepEqual(variables, { id: "T1" });
        const others = [
          own("C1", "Renamed.\n\nTwice.", "SUBMITTED"),
          own("C2", "Something else."),
          own("C3", "Renamed.\n\nTwice.", "PENDING", false),
        ];
        return data({ node: { comments: page([...others, own("C4", "Renamed.\r\n\r\nTwice.")]) } });
      })
      .onGraphql("on PullRequestReviewComment", (variables, call) => {
        assert.deepEqual(variables, { id: "C4" });
        const state = call === 1 ? "PENDING" : "SUBMITTED";
        return data({ node: { state, pullRequestReview: { id: "RV1", state } } });
      })
      .onGraphql("submitPullRequestReview", () =>
        data({ submitPullRequestReview: { pullRequestReview: { state: "COMMENTED" } } }),
      );
    await host.threads.reply(pr, "T1", "Renamed.\n\nTwice.\n");
    assert.equal(transport.writes.length, 1, "only the review is submitted");
  });

  it("fails when the reply stays invisible, so the thread is never resolved on it", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("viewerDidAuthor", () => data({ node: { comments: page([]) } }))
      .onGraphql("addPullRequestReviewThreadReply", () =>
        data({ addPullRequestReviewThreadReply: { comment: { id: "C1" } } }),
      )
      .onGraphql("on PullRequestReviewComment", () =>
        data({ node: { state: "PENDING", pullRequestReview: { id: "RV1", state: "PENDING" } } }),
      )
      .onGraphql("submitPullRequestReview", () =>
        data({ submitPullRequestReview: { pullRequestReview: { state: "PENDING" } } }),
      );
    await assert.rejects(host.threads.reply(pr, "T1", "Renamed."), (err) =>
      isHostError(err, "conflict"),
    );
  });

  it("resolves and unresolves, confirming the reported state", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("unresolveReviewThread", () =>
        data({ unresolveReviewThread: { thread: { isResolved: true } } }),
      )
      .onGraphql("resolveReviewThread", () =>
        data({ resolveReviewThread: { thread: { isResolved: true } } }),
      );
    await host.threads.setResolved(pr, "T1", true);
    await assert.rejects(host.threads.setResolved(pr, "T1", false), (err) =>
      isHostError(err, "conflict"),
    );
  });
});
