import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, isHostError } from "../../../src/forge/types.js";
import { nextQueueStep } from "../../../src/pipeline/merge/index.js";
import { setup } from "./hostSetup.js";
import { BASE, HEAD, R, pr, pullJson, repo } from "./restFixtures.js";
import { data } from "./stubTransport.js";

describe("GitHub merge queue", () => {
  const entryReply = (head: string, entry: unknown): ReturnType<typeof data> =>
    data({
      repository: { pullRequest: { id: "PR_node7", headRefOid: head, mergeQueueEntry: entry } },
    });
  const queued = {
    id: "MQE_1",
    state: "AWAITING_CHECKS",
    enqueuedAt: "2026-01-02T00:00:00Z",
    // The batch commit: another commit than the head, as soon as the queue has built one.
    headCommit: { oid: BASE },
    enqueuer: { __typename: "Bot", login: "hail-bot", databaseId: 41 },
  };

  it("reads which commit the queue built on", async () => {
    const [first, second] = ["b".repeat(40), "c".repeat(40)];
    const ask = (answer: unknown, batch = HEAD) => {
      const { transport, host } = setup();
      const reply = answer instanceof HostError ? answer : { json: answer };
      transport.on("GET", `${R}/git/commits/${HEAD}`, reply);
      return host.mergeQueue.builtOn(repo, batch);
    };
    const parents = [{ sha: first }, { sha: second }];
    assert.equal(await ask({ sha: HEAD, parents }), first);
    assert.equal(await ask({ sha: HEAD, parents: [] }), null);
    await assert.rejects(ask({ sha: first, parents }), (err) => isHostError(err, "transient"));
    await assert.rejects(ask({ sha: HEAD }), (err) => isHostError(err));
    await assert.rejects(ask({}, "main"), (err) => isHostError(err, "validation"));
    const gone = new HostError("not_found", "Not Found", 404);
    await assert.rejects(ask(gone), (err) => isHostError(err, "not_found"));
  });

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
      headSha: HEAD,
      state: "awaiting_checks",
      enqueuedAt: "2026-01-02T00:00:00Z",
      id: "MQE_1",
      enqueuedBy: { login: "hail-bot[bot]", id: "41", isBot: true },
    });
    assert.equal(await host.mergeQueue.entry(pr), null);
    assert.equal(await host.mergeQueue.enabledFor(repo, "main"), true);
    assert.equal(await host.mergeQueue.enabledFor(repo, "release"), false);
  });

  it("reads what the queue's commit stands for: the entry and everything ahead of it", async () => {
    const node = (id: string, position: number, number: number) => ({
      ...{ id, position, pullRequest: { number, headRefOid: String(number).repeat(40) } },
      headCommit: { oid: String(number).repeat(39) + "f" },
    });
    const own = { ...node("MQE_1", 2, 7), pullRequest: { number: 7, headRefOid: HEAD } };
    const whole = [node("MQE_0", 1, 5), own, node("MQE_2", 3, 9)];
    const read = async (nodes: readonly unknown[], hasNextPage: unknown, commit: unknown) => {
      const { transport, host } = setup();
      const entries = { pageInfo: { hasNextPage }, nodes };
      const entry = { id: "MQE_1", position: 2, headCommit: commit, mergeQueue: { entries } };
      transport.onGraphql("entries(first", () => entryReply(HEAD, entry));
      return host.mergeQueue.line(pr);
    };
    const five = { pr: { repo, number: 5 }, headSha: "5".repeat(40), commit: `${"5".repeat(39)}f` };
    const ahead = [five];
    const nine = { pr: { repo, number: 9 }, headSha: "9".repeat(40), commit: `${"9".repeat(39)}f` };
    const behind = [nine];
    const full = { id: "MQE_1", headSha: HEAD, commit: BASE, ahead, behind, complete: true };
    assert.deepEqual(await read(whole, false, { oid: BASE }), full);
    assert.deepEqual(await read(whole, false, null), { ...full, commit: null });
    // The queue has not built the one ahead yet, or GitHub does not say.
    for (const headCommit of [null, undefined]) {
      const unbuilt = [{ ...node("MQE_0", 1, 5), headCommit }, own];
      const line = { ...full, ahead: [{ ...five, commit: null }], behind: [] };
      assert.deepEqual(await read(unbuilt, false, { oid: BASE }), line);
    }
    // More pages, no word about them, a gap, or a list without the entry itself: more may be ahead.
    for (const [nodes, more] of [
      [whole, true],
      [whole, undefined],
      [[...whole, null], false],
      [[...whole, { id: "MQE_3", position: 1, pullRequest: null }], false],
      [[whole[0]], false],
    ] as const) {
      const line = await read(nodes, more, { oid: BASE });
      const known = nodes.length === 1 ? [] : behind;
      assert.deepEqual(
        line,
        { ...full, behind: known, complete: false },
        JSON.stringify([nodes.length, more]),
      );
    }
    const { transport, host } = setup();
    transport.onGraphql("entries(first", () => entryReply(HEAD, null));
    assert.equal(await host.mergeQueue.line(pr), null);
  });

  it("goes on waiting while the queue tests a batch commit that is not the head", async () => {
    const { transport, host } = setup();
    transport.onGraphql("mergeQueueEntry", () => entryReply(HEAD, queued));
    const entry = await host.mergeQueue.entry(pr);
    const step = nextQueueStep(
      { head: HEAD, enqueuedAt: new Date("2026-01-02T00:00:00Z") },
      {
        pr: { ok: true, value: { state: "open", headSha: HEAD } },
        entry: { ok: true, value: entry },
      },
      new Date("2026-01-02T00:05:00Z"),
      { queueStuckAfterMs: 60 * 60_000 },
    );
    assert.deepEqual(step, { kind: "waiting" });
  });

  it("reads why the queue let go of a pull request, and the commit it had built", async () => {
    const at = "2026-01-02T00:30:00Z";
    const cases: readonly (readonly [readonly unknown[], unknown])[] = [
      [[], null],
      [
        [{ createdAt: at, reason: "failed_checks", beforeCommit: { oid: BASE } }],
        { at, reason: "checks-failed", batchSha: BASE },
      ],
      [
        [{ createdAt: at, reason: "checks_timed_out", beforeCommit: { oid: BASE } }],
        { at, reason: "checks-timed-out", batchSha: BASE },
      ],
      [
        [{ createdAt: at, reason: "merge_conflict", beforeCommit: null }],
        { at, reason: "conflict" },
      ],
      [
        [{ createdAt: at, reason: "constructor", beforeCommit: { oid: BASE } }],
        { at, reason: "unknown", batchSha: BASE },
      ],
      [[{ createdAt: at, reason: null, beforeCommit: null }], { at, reason: "unknown" }],
    ];
    for (const [nodes, expected] of cases) {
      const { transport, host } = setup();
      transport.onGraphql("REMOVED_FROM_MERGE_QUEUE_EVENT", () =>
        data({ repository: { pullRequest: { timelineItems: { nodes } } } }),
      );
      assert.deepEqual(await host.mergeQueue.lastRemoval(pr), expected);
      assert.equal(transport.writes.length, 0);
    }
  });

  it("does not take an unreadable timeline for no removal", async () => {
    const { transport, host } = setup();
    transport.onGraphql("REMOVED_FROM_MERGE_QUEUE_EVENT", () =>
      data({ repository: { pullRequest: { timelineItems: null } } }),
    );
    await assert.rejects(host.mergeQueue.lastRemoval(pr), isHostError);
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
      .onGraphql("mergeQueueEntry { id state enqueuedAt", (_variables, call) =>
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
        .onGraphql("mergeQueueEntry { id state enqueuedAt", (_variables, call) =>
          entryReply(call === 1 ? HEAD : after, null),
        )
        .onGraphql("enqueuePullRequest", () => ({ json: { errors: [{ type: "UNPROCESSABLE" }] } }));
      await assert.rejects(host.mergeQueue.enqueue(pr, HEAD), (err) => isHostError(err, kind));
    }
  });

  it("does not take an error without a type for a refusal of the queue", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("mergeQueueEntry { id state enqueuedAt", () => entryReply(HEAD, null))
      .onGraphql("enqueuePullRequest", () => ({ json: { errors: [{ message: "invented" }] } }));
    await assert.rejects(host.mergeQueue.enqueue(pr, HEAD), (err) => isHostError(err, "transient"));
    assert.equal(transport.writes.length, 1, "it is not sent a second time");
  });

  it("dequeues only what is queued", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("mergeQueueEntry { id state enqueuedAt", (_variables, call) =>
        entryReply(HEAD, call === 1 ? null : queued),
      )
      .onGraphql("dequeuePullRequest", () =>
        data({ dequeuePullRequest: { mergeQueueEntry: null } }),
      );
    await host.mergeQueue.dequeue(pr);
    assert.equal(transport.writes.length, 0);
    await host.mergeQueue.dequeue(pr);
    assert.equal(transport.writes.length, 1);
    assert.equal(transport.writes[0]?.pastWritePause, true, "it does not wait for a pause");
    assert.equal(transport.requests.filter((one) => one.pastWritePause).length, 1);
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
