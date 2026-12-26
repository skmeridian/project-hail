import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AdoConversationReads } from "../../../src/forge/azure-devops/conversationReads.js";
import { AdoConversationWrites } from "../../../src/forge/azure-devops/conversationWrites.js";
import { AdoPullRequestReads } from "../../../src/forge/azure-devops/prReads.js";
import { AdoPullRequestWrites } from "../../../src/forge/azure-devops/prWrites.js";
import { AdoRepoWrites } from "../../../src/forge/azure-devops/repoWrites.js";
import { HostError } from "../../../src/forge/types.js";
import type { HttpRequest } from "../../../src/forge/types.js";
import { ALICE, BOB, BOT, HEAD, OTHER, PR, REPO, REPO_PATH } from "./support.js";
import { StubTransport, listBody, rejection, stubContext, wirePr, wireThread } from "./support.js";
import type { StubReply } from "./support.js";

const PR_ONE = new RegExp(`^${REPO_PATH}/pullrequests/7\\?`, "u");
const sub = (resource: string): RegExp =>
  new RegExp(`^${REPO_PATH}/pullRequests/7/${resource}\\?`, "u");
const kindOf = (err: unknown): string =>
  err instanceof HostError ? err.kind : `not a HostError: ${String(err)}`;
const MERGE_SHA = "c".repeat(40);
const TARGET = { kind: "pr" as const, ...PR };

/** Answers successive GETs of the pull request with successive states; the last one repeats. */
function states(...list: Record<string, unknown>[]): () => StubReply {
  let index = 0;
  return () => {
    const state = list[Math.min(index, list.length - 1)];
    index += 1;
    return { json: state };
  };
}

function setup(transport: StubTransport, polling = { attempts: 2, intervalMs: 50 }) {
  const ctx = stubContext(transport);
  const reads = new AdoPullRequestReads(ctx);
  const sleeps: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    sleeps.push(ms);
    return Promise.resolve();
  };
  const talk = new AdoConversationReads(ctx);
  return {
    sleeps,
    prs: new AdoPullRequestWrites(ctx, reads, BOT.id, sleep, polling),
    talk: new AdoConversationWrites(ctx, reads, talk, BOT.id),
    repo: new AdoRepoWrites(ctx, reads),
    sent: (method: string): HttpRequest[] => transport.requests.filter((r) => r.method === method),
  };
}

const completed = wirePr({ status: "completed", lastMergeCommit: { commitId: MERGE_SHA } });
const squash = { method: "squash" as const, expectedHead: HEAD, deleteBranch: true };

describe("azure devops merge", () => {
  it("completes at the expected head, naming it in the request, and returns the merge commit", async () => {
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { json: completed });
    const { prs, sent, sleeps } = setup(transport);
    assert.deepEqual(await prs.merge(PR, squash), { mergeCommit: MERGE_SHA });
    assert.deepEqual(sent("PATCH")[0]?.body, {
      status: "completed",
      lastMergeSourceCommit: { commitId: HEAD },
      completionOptions: { mergeStrategy: "squash", deleteSourceBranch: true },
    });
    assert.equal(sent("PATCH")[0]?.path, `${REPO_PATH}/pullrequests/7?api-version=7.1`);
    assert.deepEqual(sleeps, []);
  });

  it("maps merge methods to the documented strategies and keeps the branch by default", async () => {
    for (const [method, strategy] of [
      ["merge", "noFastForward"],
      ["rebase", "rebase"],
    ] as const) {
      const transport = new StubTransport()
        .on("GET", PR_ONE, { json: wirePr() })
        .on("PATCH", PR_ONE, { json: completed });
      const { prs, sent } = setup(transport);
      await prs.merge(PR, { method, expectedHead: HEAD.toUpperCase() });
      assert.deepEqual(
        (sent("PATCH")[0]?.body as { completionOptions: unknown }).completionOptions,
        {
          mergeStrategy: strategy,
          deleteSourceBranch: false,
        },
      );
    }
  });

  it("refuses without writing when the head moved, is unreported, or the pull request is not open", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [wirePr({ lastMergeSourceCommit: { commitId: OTHER } }), "head_moved"],
      [wirePr({ lastMergeSourceCommit: undefined }), "head_moved"],
      [wirePr({ status: "abandoned" }), "not_mergeable"],
      [wirePr({ status: "completed", lastMergeSourceCommit: { commitId: OTHER } }), "head_moved"],
    ];
    for (const [state, kind] of cases) {
      const transport = new StubTransport().on("GET", PR_ONE, { json: state });
      const { prs, sent } = setup(transport);
      assert.equal(kindOf(await rejection(prs.merge(PR, squash))), kind);
      assert.equal(sent("PATCH").length, 0);
    }
  });

  it("is harmless when repeated after the merge already happened", async () => {
    const transport = new StubTransport().on("GET", PR_ONE, { json: completed });
    const { prs, sent } = setup(transport);
    assert.deepEqual(await prs.merge(PR, squash), { mergeCommit: MERGE_SHA });
    assert.equal(sent("PATCH").length, 0);
  });

  it("explains a refused completion by reading the pull request again", async () => {
    const refuse = { error: new HostError("conflict", "refused", 409) };
    const moved = new StubTransport()
      .on("GET", PR_ONE, states(wirePr(), wirePr({ lastMergeSourceCommit: { commitId: OTHER } })))
      .on("PATCH", PR_ONE, refuse);
    assert.equal(kindOf(await rejection(setup(moved).prs.merge(PR, squash))), "head_moved");

    const policy = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, refuse);
    assert.equal(kindOf(await rejection(setup(policy).prs.merge(PR, squash))), "not_mergeable");

    const raced = new StubTransport()
      .on("GET", PR_ONE, states(wirePr(), completed))
      .on("PATCH", PR_ONE, refuse);
    assert.deepEqual(await setup(raced).prs.merge(PR, squash), { mergeCommit: MERGE_SHA });

    const outage = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { error: new HostError("transient", "down", 503) });
    assert.equal(kindOf(await rejection(setup(outage).prs.merge(PR, squash))), "transient");
  });

  it("reads back a queued completion until it finishes", async () => {
    const queued = wirePr({ mergeStatus: "queued" });
    const transport = new StubTransport()
      .on("GET", PR_ONE, states(wirePr(), queued, completed))
      .on("PATCH", PR_ONE, { json: queued });
    const { prs, sleeps, sent } = setup(transport);
    assert.deepEqual(await prs.merge(PR, squash), { mergeCommit: MERGE_SHA });
    assert.deepEqual(sleeps, [50, 50]);
    assert.equal(sent("PATCH").length, 1, "a queued completion is never re-sent");
  });

  it("gives up as transient, not as success, when the completion stays queued", async () => {
    const queued = wirePr({ mergeStatus: "queued" });
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: queued })
      .on("PATCH", PR_ONE, { json: queued });
    const { prs, sleeps } = setup(transport);
    assert.equal(kindOf(await rejection(prs.merge(PR, squash))), "transient");
    assert.equal(sleeps.length, 2);
  });

  it("reports what the service says stopped the completion", async () => {
    const outcomes: [string, string][] = [
      ["conflicts", "conflict"],
      ["rejectedByPolicy", "not_mergeable"],
      ["failure", "not_mergeable"],
    ];
    for (const [mergeStatus, kind] of outcomes) {
      const transport = new StubTransport()
        .on("GET", PR_ONE, { json: wirePr() })
        .on("PATCH", PR_ONE, { json: wirePr({ mergeStatus }) });
      assert.equal(
        kindOf(await rejection(setup(transport).prs.merge(PR, squash))),
        kind,
        mergeStatus,
      );
    }
    const moved = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { json: wirePr({ lastMergeSourceCommit: { commitId: OTHER } }) });
    assert.equal(kindOf(await rejection(setup(moved).prs.merge(PR, squash))), "head_moved");
  });
});

describe("azure devops auto-complete and pull request updates", () => {
  it("arms auto-complete in the bot's name only at the expected head", async () => {
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { json: wirePr({ autoCompleteSetBy: BOT }) });
    const { prs, sent } = setup(transport);
    await prs.armAutoComplete(PR, { method: "squash", expectedHead: HEAD });
    assert.deepEqual(sent("PATCH")[0]?.body, {
      autoCompleteSetBy: { id: BOT.id },
      completionOptions: { mergeStrategy: "squash", deleteSourceBranch: false },
    });

    const stale = new StubTransport().on("GET", PR_ONE, {
      json: wirePr({ lastMergeSourceCommit: { commitId: OTHER } }),
    });
    const other = setup(stale);
    assert.equal(
      kindOf(
        await rejection(other.prs.armAutoComplete(PR, { method: "squash", expectedHead: HEAD })),
      ),
      "head_moved",
    );
    assert.equal(other.sent("PATCH").length, 0);

    const ignored = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { json: wirePr() });
    assert.equal(
      kindOf(
        await rejection(
          setup(ignored).prs.armAutoComplete(PR, { method: "merge", expectedHead: HEAD }),
        ),
      ),
      "unsupported",
    );
  });

  it("disarms auto-complete only when it is armed", async () => {
    const idle = new StubTransport().on("GET", PR_ONE, { json: wirePr() });
    const first = setup(idle);
    await first.prs.disarmAutoComplete(PR);
    assert.equal(first.sent("PATCH").length, 0);

    const armed = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr({ autoCompleteSetBy: BOT }) })
      .on("PATCH", PR_ONE, { json: wirePr() });
    const second = setup(armed);
    await second.prs.disarmAutoComplete(PR);
    assert.deepEqual(second.sent("PATCH")[0]?.body, {
      autoCompleteSetBy: { id: "00000000-0000-0000-0000-000000000000" },
    });
  });

  it("updates only the given fields and sends nothing for an empty patch", async () => {
    const transport = new StubTransport().on("PATCH", PR_ONE, {
      json: wirePr({ targetRefName: "refs/heads/release" }),
    });
    const { prs, sent } = setup(transport);
    await prs.update(PR, {});
    assert.equal(sent("PATCH").length, 0);
    await prs.update(PR, { title: "New title", body: "New body", baseBranch: "release" });
    assert.deepEqual(sent("PATCH")[0]?.body, {
      title: "New title",
      description: "New body",
      targetRefName: "refs/heads/release",
    });
    const ignored = new StubTransport().on("PATCH", PR_ONE, { json: wirePr() });
    assert.equal(
      kindOf(await rejection(setup(ignored).prs.update(PR, { baseBranch: "release" }))),
      "unsupported",
    );
  });

  it("changes the draft flag only when needed and notices when the service ignores it", async () => {
    const same = new StubTransport().on("GET", PR_ONE, { json: wirePr({ isDraft: true }) });
    const first = setup(same);
    await first.prs.setDraft(PR, true);
    assert.equal(first.sent("PATCH").length, 0);

    const works = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { json: wirePr({ isDraft: true }) });
    const second = setup(works);
    await second.prs.setDraft(PR, true);
    assert.deepEqual(second.sent("PATCH")[0]?.body, { isDraft: true });

    const ignored = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PATCH", PR_ONE, { json: wirePr() });
    assert.equal(kindOf(await rejection(setup(ignored).prs.setDraft(PR, true))), "unsupported");
  });

  it("creates a pull request from branch names", async () => {
    const transport = new StubTransport()
      .on("POST", new RegExp(`^${REPO_PATH}/pullrequests\\?`, "u"), { json: wirePr() })
      .on("GET", PR_ONE, { json: wirePr() });
    const { prs, sent } = setup(transport);
    const created = await prs.create(REPO, {
      head: "feature/widget",
      base: "main",
      title: "Add a widget",
      body: "Adds it.",
      draft: true,
    });
    assert.equal(created.ref.number, 7);
    assert.deepEqual(sent("POST")[0]?.body, {
      sourceRefName: "refs/heads/feature/widget",
      targetRefName: "refs/heads/main",
      title: "Add a widget",
      description: "Adds it.",
      isDraft: true,
    });
  });
});

describe("azure devops thread and reviewer writes", () => {
  it("posts a comment as a closed thread so it never counts as an unresolved thread", async () => {
    const transport = new StubTransport().on("POST", sub("threads"), {
      json: wireThread(9, {
        status: "closed",
        comments: [
          {
            id: 1,
            author: BOT,
            content: "Stopped: checks failed.",
            publishedDate: "2026-03-01T12:00:00Z",
            commentType: "text",
          },
        ],
      }),
    });
    const { talk, sent } = setup(transport);
    const comment = await talk.post(TARGET, "Stopped: checks failed.", { as: "operator" });
    assert.deepEqual(comment, {
      id: "9-1",
      author: { login: "hail-bot", id: BOT.id },
      body: "Stopped: checks failed.",
      createdAt: "2026-03-01T12:00:00Z",
    });
    assert.deepEqual(sent("POST")[0]?.body, {
      comments: [{ parentCommentId: 0, content: "Stopped: checks failed.", commentType: "text" }],
      status: "closed",
    });
    assert.equal(sent("POST")[0]?.identity, "operator");
    assert.equal(
      kindOf(await rejection(talk.post({ kind: "issue", repo: REPO, number: 1 }, "x"))),
      "unsupported",
    );
  });

  it("replies under the first comment of an existing thread", async () => {
    const transport = new StubTransport()
      .on("GET", sub("threads"), listBody([wireThread(5), wireThread(6, { isDeleted: true })]))
      .on("POST", sub("threads/5/comments"), {
        json: { id: 2, parentCommentId: 1, content: "Fixed." },
      });
    const { talk, sent } = setup(transport);
    await talk.reply(PR, "5", "Fixed.");
    assert.deepEqual(sent("POST")[0]?.body, {
      content: "Fixed.",
      parentCommentId: 1,
      commentType: "text",
    });
    assert.equal(kindOf(await rejection(talk.reply(PR, "6", "x"))), "not_found");
    assert.equal(kindOf(await rejection(talk.reply(PR, "77", "x"))), "not_found");
    assert.equal(kindOf(await rejection(talk.reply(PR, "5/../6", "x"))), "validation");
  });

  it("resolves and reopens a thread, leaving one that is already in that state alone", async () => {
    const transport = new StubTransport()
      .on("GET", sub("threads"), listBody([wireThread(5), wireThread(6, { status: "wontFix" })]))
      .on("PATCH", sub("threads/5"), { json: wireThread(5, { status: "fixed" }) })
      .on("PATCH", sub("threads/6"), { json: wireThread(6, { status: "active" }) });
    const { talk, sent } = setup(transport);
    await talk.setResolved(PR, "6", true);
    await talk.setResolved(PR, "5", false);
    assert.equal(sent("PATCH").length, 0);
    await talk.setResolved(PR, "5", true);
    await talk.setResolved(PR, "6", false);
    assert.deepEqual(
      sent("PATCH").map((r) => r.body),
      [{ status: "fixed" }, { status: "active" }],
    );
  });

  it("notices when the service does not change a thread status", async () => {
    const transport = new StubTransport()
      .on("GET", sub("threads"), listBody([wireThread(5)]))
      .on("PATCH", sub("threads/5"), { json: wireThread(5) });
    assert.equal(
      kindOf(await rejection(setup(transport).talk.setResolved(PR, "5", true))),
      "validation",
    );
  });

  it("approves with a vote at the reviewed head and posts the text as a comment", async () => {
    const reviewer = new RegExp(`^${REPO_PATH}/pullRequests/7/reviewers/${BOT.id}\\?`, "u");
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr() })
      .on("PUT", reviewer, { json: { ...BOT, vote: 10 } })
      .on("POST", sub("threads"), { json: wireThread(9, { status: "closed" }) });
    const { talk, sent } = setup(transport);
    await talk.approve(PR, "Looks right.", { expectedHead: HEAD });
    assert.deepEqual(sent("PUT")[0]?.body, { vote: 10, id: BOT.id });
    assert.equal(sent("POST").length, 1);
    await talk.approve(PR, "  ");
    assert.equal(sent("POST").length, 1, "an empty body posts no comment");
  });

  it("does not approve a moved head, a closed pull request, or twice", async () => {
    const moved = new StubTransport().on("GET", PR_ONE, { json: wirePr() });
    const first = setup(moved);
    assert.equal(
      kindOf(await rejection(first.talk.approve(PR, "ok", { expectedHead: OTHER }))),
      "head_moved",
    );
    const closed = new StubTransport().on("GET", PR_ONE, { json: wirePr({ status: "abandoned" }) });
    assert.equal(kindOf(await rejection(setup(closed).talk.approve(PR, "ok"))), "validation");
    const already = new StubTransport().on("GET", PR_ONE, {
      json: wirePr({ reviewers: [{ ...BOT, id: BOT.id.toUpperCase(), vote: 5 }] }),
    });
    const third = setup(already);
    await third.talk.approve(PR, "ok", { expectedHead: HEAD });
    assert.equal(
      first.sent("PUT").length + third.sent("PUT").length + third.sent("POST").length,
      0,
    );
  });

  it("adds only reviewers who are not on the pull request, by identity id", async () => {
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr({ reviewers: [{ ...ALICE, vote: 10 }] }) })
      .on("PUT", /\/reviewers\//u, { json: { ...BOB, vote: 0 } });
    const { talk, sent } = setup(transport);
    await talk.requestReview(PR, [ALICE.id, BOB.id]);
    assert.deepEqual(
      sent("PUT").map((r) => [r.path, r.body]),
      [
        [
          `${REPO_PATH}/pullRequests/7/reviewers/${BOB.id}?api-version=7.1`,
          { vote: 0, id: BOB.id },
        ],
      ],
    );
    assert.equal(kindOf(await rejection(talk.requestReview(PR, ["bob"]))), "validation");
    assert.equal(sent("PUT").length, 1);
  });
});

describe("azure devops label, branch and status writes", () => {
  const labels = listBody([
    { name: "bot", active: true },
    { name: "needs human", active: true },
  ]);

  it("adds only missing labels and removes only present ones", async () => {
    const transport = new StubTransport()
      .on("GET", sub("labels"), labels)
      .on("POST", sub("labels"), { json: { name: "ready" } })
      .on("DELETE", sub("labels/needs%20human"), { json: undefined })
      .on("DELETE", sub("labels/bot"), { error: new HostError("not_found", "gone", 404) });
    const { repo, sent } = setup(transport);
    await repo.addLabels(TARGET, ["bot", "ready", "ready"]);
    assert.deepEqual(
      sent("POST").map((r) => r.body),
      [{ name: "ready" }],
    );
    await repo.removeLabels(TARGET, ["needs human", "absent", "bot"]);
    assert.equal(sent("DELETE").length, 2);
    assert.equal(await repo.ensureLabel(), "exists");
  });

  it("deletes a branch at the expected commit only, and treats a missing branch as done", async () => {
    const refs = /\/refs\?filter=heads%2Ffeature%2Fwidget&/u;
    const post = new RegExp(`^${REPO_PATH}/refs\\?api-version=7\\.1$`, "u");
    const transport = new StubTransport()
      .on("GET", refs, listBody([{ name: "refs/heads/feature/widget", objectId: HEAD }]))
      .on(
        "POST",
        post,
        listBody([{ name: "refs/heads/feature/widget", success: true, updateStatus: "succeeded" }]),
      );
    const { repo, sent } = setup(transport);
    await repo.deleteBranch(REPO, "feature/widget", HEAD);
    assert.deepEqual(sent("POST")[0]?.body, [
      { name: "refs/heads/feature/widget", oldObjectId: HEAD, newObjectId: "0".repeat(40) },
    ]);

    const gone = new StubTransport().on("GET", refs, listBody([]));
    const second = setup(gone);
    await second.repo.deleteBranch(REPO, "feature/widget", HEAD);
    assert.equal(second.sent("POST").length, 0);

    const moved = new StubTransport().on(
      "GET",
      refs,
      listBody([{ name: "refs/heads/feature/widget", objectId: OTHER }]),
    );
    const third = setup(moved);
    const stale = await rejection(third.repo.deleteBranch(REPO, "feature/widget", HEAD));
    assert.equal(kindOf(stale), "head_moved");
    assert.equal(third.sent("POST").length, 0);

    const refused = new StubTransport()
      .on("GET", refs, listBody([{ name: "refs/heads/feature/widget", objectId: HEAD }]))
      .on("POST", post, listBody([{ success: false, updateStatus: "staleOldObjectId" }]));
    const err = await rejection(setup(refused).repo.deleteBranch(REPO, "feature/widget", HEAD));
    assert.equal(kindOf(err), "conflict");
    assert.ok(err instanceof Error && err.message.includes("staleOldObjectId"));
  });

  it("publishes a status on the newest iteration only when it is the expected head", async () => {
    const iterations = listBody([
      { id: 1, sourceRefCommit: { commitId: OTHER } },
      { id: 2, sourceRefCommit: { commitId: HEAD } },
    ]);
    const transport = new StubTransport()
      .on("GET", sub("iterations"), iterations)
      .on("POST", sub("statuses"), {
        json: { state: "succeeded", context: { name: "gate", genre: "hail" } },
      });
    const { repo, sent } = setup(transport);
    await repo.publishStatus(PR, {
      name: "gate",
      state: "succeeded",
      description: "All conditions hold.",
      expectedHead: HEAD,
    });
    assert.deepEqual(sent("POST")[0]?.body, {
      state: "succeeded",
      description: "All conditions hold.",
      context: { name: "gate", genre: "hail" },
      iterationId: 2,
    });
    const stale = repo.publishStatus(PR, {
      name: "gate",
      state: "succeeded",
      description: "x",
      expectedHead: OTHER,
    });
    assert.equal(kindOf(await rejection(stale)), "head_moved");
    assert.equal(sent("POST").length, 1);
  });
});
