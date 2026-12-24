import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, isHostError } from "../../../src/forge/types.js";
import { BASE, HEAD, R, page, pr, pullJson, repo } from "./restFixtures.js";
import { setup } from "./hostSetup.js";
import { data } from "./stubTransport.js";

const target = { kind: "pr", ...pr } as const;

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
                page([comment("bob", "Please rename."), comment("hail-bot", "Done.", "PENDING")]),
              ),
            ],
            "c1",
          )
        : threadsReply([
            thread("T2", page([comment("bob", "Typo.")]), {
              isResolved: true,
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
        replies: [{ author: { login: "hail-bot", isBot: false }, body: "Done.", published: false }],
      },
      {
        id: "T2",
        resolved: true,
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

  it("fails when the reply stays invisible, so the thread is never resolved on it", async () => {
    const { transport, host } = setup();
    transport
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

describe("GitHub merge queue", () => {
  const entryReply = (head: string, entry: unknown): ReturnType<typeof data> =>
    data({
      repository: { pullRequest: { id: "PR_node7", headRefOid: head, mergeQueueEntry: entry } },
    });
  const queued = {
    state: "AWAITING_CHECKS",
    enqueuedAt: "2026-01-02T00:00:00Z",
    headCommit: { oid: BASE },
  };

  it("reads the queue entry and whether a branch has a queue", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("mergeQueueEntry", (_variables, call) =>
        entryReply(HEAD, call === 1 ? queued : null),
      )
      .onGraphql("mergeQueue(branch", (variables) =>
        data({ repository: { mergeQueue: variables["branch"] === "main" ? { id: "MQ" } : null } }),
      );
    assert.deepEqual(await host.mergeQueue.entry(pr), {
      pr,
      headSha: BASE,
      state: "awaiting_checks",
      enqueuedAt: "2026-01-02T00:00:00Z",
    });
    assert.equal(await host.mergeQueue.entry(pr), null);
    assert.equal(await host.mergeQueue.enabledFor(repo, "main"), true);
    assert.equal(await host.mergeQueue.enabledFor(repo, "release"), false);
  });

  it("refuses a stale head before sending anything", async () => {
    const { transport, host } = setup();
    transport.onGraphql("mergeQueueEntry", () => entryReply(BASE, null));
    await assert.rejects(host.mergeQueue.enqueue(pr, HEAD), (err) =>
      isHostError(err, "head_moved"),
    );
    assert.equal(transport.writes.length, 0);
  });

  it("enqueues with the head guard, and leaves a queued pull request alone", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("mergeQueueEntry { state enqueuedAt", (_variables, call) =>
        entryReply(HEAD, call === 1 ? null : queued),
      )
      .onGraphql("enqueuePullRequest", (variables) => {
        assert.deepEqual(variables, { id: "PR_node7", head: HEAD });
        return data({ enqueuePullRequest: { mergeQueueEntry: { state: "QUEUED" } } });
      });
    await host.mergeQueue.enqueue(pr, HEAD);
    await host.mergeQueue.enqueue(pr, HEAD);
    assert.equal(transport.writes.length, 1);
  });

  it("classifies a refused enqueue by reading the head again", async () => {
    for (const [after, kind] of [
      [HEAD, "not_mergeable"],
      [BASE, "head_moved"],
    ] as const) {
      const { transport, host } = setup();
      transport
        .onGraphql("mergeQueueEntry { state enqueuedAt", (_variables, call) =>
          entryReply(call === 1 ? HEAD : after, null),
        )
        .onGraphql("enqueuePullRequest", () => ({ json: { errors: [{ type: "UNPROCESSABLE" }] } }));
      await assert.rejects(host.mergeQueue.enqueue(pr, HEAD), (err) => isHostError(err, kind));
    }
  });

  it("dequeues only what is queued", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("mergeQueueEntry { state enqueuedAt", (_variables, call) =>
        entryReply(HEAD, call === 1 ? null : queued),
      )
      .onGraphql("dequeuePullRequest", () =>
        data({ dequeuePullRequest: { mergeQueueEntry: null } }),
      );
    await host.mergeQueue.dequeue(pr);
    assert.equal(transport.writes.length, 0);
    await host.mergeQueue.dequeue(pr);
    assert.equal(transport.writes.length, 1);
  });
});

describe("GitHub branch update", () => {
  const state = (mergeable: string): ReturnType<typeof data> =>
    data({
      repository: {
        pullRequest: {
          headRefOid: HEAD,
          isDraft: false,
          mergeable,
          mergeStateStatus: mergeable === "CONFLICTING" ? "DIRTY" : "CLEAN",
          isInMergeQueue: false,
          autoMergeRequest: null,
        },
      },
    });
  const refused = new HostError("validation", "unprocessable", 422);

  it("sends the expected head", async () => {
    const { transport, host } = setup();
    transport.on("PUT", `${R}/pulls/7/update-branch`, {
      status: 202,
      json: { message: "scheduled" },
    });
    await host.branchSync.updateFromBase(pr, HEAD);
    assert.deepEqual(transport.requests[0]?.body, { expected_head_sha: HEAD });
  });

  it("tells a moved head, a conflict and an up-to-date branch apart", async () => {
    const moved = setup();
    moved.transport
      .on("PUT", `${R}/pulls/7/update-branch`, refused)
      .on("GET", `${R}/pulls/7`, { json: pullJson() });
    await assert.rejects(moved.host.branchSync.updateFromBase(pr, BASE), (err) =>
      isHostError(err, "head_moved"),
    );

    const conflicting = setup();
    conflicting.transport
      .on("PUT", `${R}/pulls/7/update-branch`, refused)
      .on("GET", `${R}/pulls/7`, { json: pullJson() })
      .onGraphql("mergeStateStatus", () => state("CONFLICTING"));
    await assert.rejects(conflicting.host.branchSync.updateFromBase(pr, HEAD), (err) =>
      isHostError(err, "conflict"),
    );

    for (const [behind, ok] of [
      [0, true],
      [2, false],
    ] as const) {
      const current = setup();
      current.transport
        .on("PUT", `${R}/pulls/7/update-branch`, refused)
        .on("GET", `${R}/pulls/7`, { json: pullJson() })
        .on("GET", `${R}/compare/main...${HEAD}`, { json: { behind_by: behind, ahead_by: 1 } })
        .onGraphql("mergeStateStatus", () => state("MERGEABLE"));
      const update = current.host.branchSync.updateFromBase(pr, HEAD);
      if (ok) await update;
      else await assert.rejects(update, (err) => isHostError(err, "validation"));
    }
  });
});

describe("GitHub edit history", () => {
  const subject = (extra: Record<string, unknown>): ReturnType<typeof data> =>
    data({
      repository: {
        issueOrPullRequest: {
          author: { __typename: "User", login: "alice" },
          editor: null,
          lastEditedAt: null,
          timelineItems: { nodes: [] },
          ...extra,
        },
      },
    });

  it("names the author for text that was never changed", async () => {
    const { transport, host } = setup();
    transport.onGraphql("RENAMED_TITLE_EVENT", () => subject({}));
    const alice = { login: "alice", isBot: false };
    assert.deepEqual(await host.editHistory.lastEditors(target), { body: alice, title: alice });
  });

  it("names the last editor, and nobody when the editor is gone", async () => {
    const { transport, host } = setup();
    transport.onGraphql("RENAMED_TITLE_EVENT", (_variables, call) =>
      subject({
        lastEditedAt: "2026-01-03T00:00:00Z",
        editor: call === 1 ? { __typename: "User", login: "mallory" } : null,
        timelineItems: { nodes: [{ actor: { __typename: "Bot", login: "renamer" } }] },
      }),
    );
    assert.deepEqual(await host.editHistory.lastEditors(target), {
      body: { login: "mallory", isBot: false },
      title: { login: "renamer[bot]", isBot: true },
    });
    assert.equal((await host.editHistory.lastEditors(target)).body, null);
  });

  it("finds the latest time a label was added", async () => {
    const { transport, host } = setup();
    transport.onGraphql("LABELED_EVENT", () =>
      data({
        repository: {
          issueOrPullRequest: {
            timelineItems: page([
              { createdAt: "2026-01-02T00:00:00Z", label: { name: "bot" } },
              { createdAt: "2026-01-05T00:00:00Z", label: { name: "Bot" } },
              { createdAt: "2026-01-09T00:00:00Z", label: { name: "docs" } },
            ]),
          },
        },
      }),
    );
    assert.equal(await host.editHistory.labelAddedAt(target, "bot"), "2026-01-05T00:00:00Z");
    assert.equal(await host.editHistory.labelAddedAt(target, "absent"), null);
  });
});

describe("GitHub checks at a pull request head", () => {
  const rollup = (oid: string, nodes: unknown[] | null): ReturnType<typeof data> =>
    data({
      repository: {
        pullRequest: {
          headRefOid: HEAD,
          commits: {
            nodes: [
              {
                commit: {
                  oid,
                  statusCheckRollup: nodes === null ? null : { contexts: page(nodes) },
                },
              },
            ],
          },
        },
      },
    });

  it("marks required checks and carries source and attempt", async () => {
    const { transport, host } = setup();
    transport.onGraphql("statusCheckRollup", (variables) => {
      assert.equal(variables["number"], 7);
      return rollup(HEAD, [
        {
          __typename: "CheckRun",
          databaseId: 1,
          name: "ci",
          status: "COMPLETED",
          conclusion: "STARTUP_FAILURE",
          startedAt: "2026-01-02T00:00:00Z",
          completedAt: "2026-01-02T00:01:00Z",
          permalink: "https://forge.example/octo-org/widgets/runs/1",
          isRequired: true,
          checkSuite: {
            databaseId: 500,
            app: { databaseId: 11, slug: "widget-ci" },
            workflowRun: { runAttempt: 2 },
          },
        },
        {
          __typename: "StatusContext",
          context: "license",
          state: "EXPECTED",
          createdAt: "2026-01-02T00:00:00Z",
          targetUrl: null,
          isRequired: true,
          creator: null,
        },
      ]);
    });
    const { headSha, checks } = await host.checks.atPullRequestHead(pr);
    assert.equal(headSha, HEAD);
    assert.deepEqual(
      checks.map((check) => [
        check.name,
        check.status,
        check.conclusion,
        check.required,
        check.runAttempt,
      ]),
      [
        ["ci", "completed", "failure", true, 2],
        ["license", "queued", undefined, true, undefined],
      ],
    );
    assert.deepEqual(checks[0]?.app, { id: "11", slug: "widget-ci" });
  });

  it("returns no checks when nothing reported, and refuses a head that moved mid-read", async () => {
    const quiet = setup();
    quiet.transport.onGraphql("statusCheckRollup", () => rollup(HEAD, null));
    assert.deepEqual(await quiet.host.checks.atPullRequestHead(pr), { headSha: HEAD, checks: [] });

    const moved = setup();
    moved.transport.onGraphql("statusCheckRollup", () => rollup(BASE, []));
    await assert.rejects(moved.host.checks.atPullRequestHead(pr), (err) =>
      isHostError(err, "transient"),
    );
  });
});
