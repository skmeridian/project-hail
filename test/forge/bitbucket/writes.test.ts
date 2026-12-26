import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createBitbucketCodeHost } from "../../../src/forge/bitbucket/index.js";
import type { BitbucketCodeHost } from "../../../src/forge/bitbucket/index.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { CodeHost } from "../../../src/forge/types.js";
import { ALICE, BASE, BOB, BOT, HEAD, HEAD_SHORT, MERGE, PR, REPO } from "./fixtures.js";
import { account, comment, commit, pullRequest } from "./fixtures.js";
import { StubTransport, withStatus } from "./stubTransport.js";

const PULL = `${BASE}/pullrequests/7`;
const OTHER = "b".repeat(40);
const rejectsWith = (kind: HostError["kind"]) => (err: unknown) => isHostError(err, kind);
const posts = (transport: StubTransport): string[] =>
  transport.calls().filter((call) => !call.startsWith("GET "));

function host(transport: StubTransport): BitbucketCodeHost {
  transport
    .on(`GET ${BASE}/commit/${HEAD_SHORT}`, commit())
    .on(`GET ${BASE}/commit/${MERGE.slice(0, 12)}`, commit(MERGE));
  return createBitbucketCodeHost({
    transport,
    options: { forgeId: "bb", defaultForgeId: "main", botUuid: BOT },
    credentials: { bot: { type: "access-token", token: "invented-bot-value" } },
  });
}

const merged = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  pullRequest({ state: "MERGED", merge_commit: { hash: MERGE.slice(0, 12) }, ...over });
const botState = (state: string | null): Record<string, unknown> =>
  pullRequest({ participants: [{ user: account(BOT, "app_user"), state }] });

describe("bitbucket code host", () => {
  it("satisfies the contract and omits what the capabilities say is missing", () => {
    const built: CodeHost = host(new StubTransport());
    assert.equal(built.kind, "bitbucket");
    assert.equal(built.instance, "https://api.bitbucket.org/2.0");
    for (const absent of ["labels", "branchSync", "mergeQueue", "editHistory", "issues"]) {
      assert.equal(absent in built, false, absent);
    }
    assert.equal(typeof built.threads.setResolved, "function");
    assert.equal(typeof built.reviews.requestReview, "function");
  });
});

describe("bitbucket merge with the emulated head guard", () => {
  it("re-reads the head, merges with an explicit strategy and verifies the result", async () => {
    const transport = new StubTransport()
      .on(`GET ${PULL}`, pullRequest())
      .on(`POST ${PULL}/merge`, merged());
    const result = await host(transport).prs.merge(PR, { method: "squash", expectedHead: HEAD });
    assert.deepEqual(result, { mergeCommit: MERGE });
    assert.deepEqual(transport.bodies(`POST ${PULL}/merge`), [
      { type: "pullrequest", merge_strategy: "squash", close_source_branch: false },
    ]);
    assert.ok(
      transport.calls().indexOf(`GET ${PULL}`) < transport.calls().indexOf(`POST ${PULL}/merge`),
    );
  });

  it("refuses with head_moved, and sends no merge, when the head is not the reviewed commit", async () => {
    const transport = new StubTransport().on(`GET ${PULL}`, pullRequest());
    await assert.rejects(
      host(transport).prs.merge(PR, { method: "merge", expectedHead: OTHER }),
      rejectsWith("head_moved"),
    );
    assert.deepEqual(posts(transport), []);
  });

  it("refuses a closed, draft or queued pull request and a strategy the branch forbids", async () => {
    const cases: [Record<string, unknown>, "merge" | "rebase"][] = [
      [pullRequest({ state: "DECLINED" }), "merge"],
      [pullRequest({ draft: true }), "merge"],
      [pullRequest({ queued: true }), "merge"],
      [pullRequest(), "rebase"],
    ];
    for (const [raw, method] of cases) {
      const transport = new StubTransport().on(`GET ${PULL}`, raw);
      await assert.rejects(
        host(transport).prs.merge(PR, { method, expectedHead: HEAD }),
        rejectsWith("not_mergeable"),
      );
      assert.deepEqual(posts(transport), []);
    }
  });

  it("is idempotent: an already merged pull request is confirmed, not merged again", async () => {
    const transport = new StubTransport().on(`GET ${PULL}`, merged());
    const result = await host(transport).prs.merge(PR, { method: "merge", expectedHead: HEAD });
    assert.deepEqual(result, { mergeCommit: MERGE });
    assert.deepEqual(posts(transport), []);
    const elsewhere = new StubTransport().on(`GET ${PULL}`, merged());
    await assert.rejects(
      host(elsewhere).prs.merge(PR, { method: "merge", expectedHead: OTHER }),
      rejectsWith("head_moved"),
    );
  });

  it("fails loudly when Bitbucket merged a different head than the one checked", async () => {
    const raced = merged({
      source: { branch: { name: "feature/widget" }, commit: { hash: OTHER.slice(0, 12) } },
    });
    const transport = new StubTransport()
      .on(`GET ${PULL}`, pullRequest())
      .on(`POST ${PULL}/merge`, raced);
    await assert.rejects(
      host(transport).prs.merge(PR, { method: "merge", expectedHead: HEAD }),
      rejectsWith("head_moved"),
    );
  });

  it("settles a 202 by reading: merged, queued, or still running", async () => {
    const run = (after: Record<string, unknown>): Promise<{ mergeCommit?: string }> => {
      const transport = new StubTransport()
        .on(`GET ${PULL}`, pullRequest(), after)
        .on(`POST ${PULL}/merge`, withStatus(202));
      return host(transport).prs.merge(PR, { method: "merge", expectedHead: HEAD });
    };
    assert.deepEqual(await run(merged()), { mergeCommit: MERGE });
    await assert.rejects(run(pullRequest({ queued: true })), rejectsWith("not_mergeable"));
    await assert.rejects(run(pullRequest()), rejectsWith("transient"));
  });

  it("maps 409 by re-reading the head, 400 to not_mergeable, and lets a timeout retry", async () => {
    const run = (error: HostError, after: Record<string, unknown>): Promise<unknown> => {
      const transport = new StubTransport()
        .on(`GET ${PULL}`, pullRequest(), after)
        .on(`POST ${PULL}/merge`, error);
      return host(transport).prs.merge(PR, { method: "merge", expectedHead: HEAD });
    };
    const moved = pullRequest({
      source: { branch: { name: "feature/widget" }, commit: { hash: OTHER.slice(0, 12) } },
    });
    const conflict = new HostError("conflict", "HTTP 409", 409);
    await assert.rejects(run(conflict, moved), rejectsWith("head_moved"));
    await assert.rejects(run(conflict, pullRequest()), rejectsWith("transient"));
    await assert.rejects(
      run(new HostError("validation", "HTTP 400", 400), pullRequest()),
      rejectsWith("not_mergeable"),
    );
    await assert.rejects(
      run(new HostError("validation", "HTTP 555", 555), pullRequest()),
      rejectsWith("transient"),
    );
  });

  it("asks Bitbucket to delete the branch only when told to, and needs a full commit id", async () => {
    const transport = new StubTransport()
      .on(`GET ${PULL}`, pullRequest())
      .on(`POST ${PULL}/merge`, merged());
    const built = host(transport);
    await built.prs.merge(PR, { method: "merge", expectedHead: HEAD, deleteBranch: true });
    assert.deepEqual(transport.bodies(`POST ${PULL}/merge`), [
      { type: "pullrequest", merge_strategy: "merge_commit", close_source_branch: true },
    ]);
    await assert.rejects(
      built.prs.merge(PR, { method: "merge", expectedHead: HEAD_SHORT }),
      rejectsWith("validation"),
    );
  });
});

describe("bitbucket approvals", () => {
  it("checks the head, approves, and posts the body as a comment", async () => {
    const transport = new StubTransport()
      .on(`GET ${PULL}`, botState(null))
      .on(`POST ${PULL}/approve`, { approved: true })
      .on(`POST ${PULL}/comments`, withStatus(201, comment(50)));
    await host(transport).reviews.approve(PR, "Looks right.", { expectedHead: HEAD });
    assert.deepEqual(posts(transport), [`POST ${PULL}/approve`, `POST ${PULL}/comments`]);
    assert.deepEqual(transport.bodies(`POST ${PULL}/comments`), [
      { content: { raw: "Looks right." } },
    ]);
  });

  it("does not approve a head other than the expected one", async () => {
    const transport = new StubTransport().on(`GET ${PULL}`, botState(null));
    await assert.rejects(
      host(transport).reviews.approve(PR, "", { expectedHead: OTHER }),
      rejectsWith("head_moved"),
    );
    assert.deepEqual(posts(transport), []);
  });

  it("does nothing when the bot already approved, so a repeated job is harmless", async () => {
    const transport = new StubTransport().on(`GET ${PULL}`, botState("approved"));
    await host(transport).reviews.approve(PR, "Looks right.", { expectedHead: HEAD });
    assert.deepEqual(posts(transport), []);
  });

  it("requests and withdraws changes only when the position differs", async () => {
    const transport = new StubTransport()
      .on(
        `GET ${PULL}`,
        botState(null),
        botState("changes_requested"),
        botState("changes_requested"),
        botState(null),
      )
      .on(`POST ${PULL}/request-changes`, {})
      .on(`DELETE ${PULL}/request-changes`, withStatus(204));
    const built = host(transport);
    await built.reviews.requestChanges(PR, { expectedHead: HEAD });
    await built.reviews.requestChanges(PR);
    await built.reviews.withdrawChangeRequest(PR);
    await built.reviews.withdrawChangeRequest(PR);
    assert.deepEqual(posts(transport), [
      `POST ${PULL}/request-changes`,
      `DELETE ${PULL}/request-changes`,
    ]);
  });

  it("adds a reviewer by sending the whole list, and skips one already present", async () => {
    const transport = new StubTransport()
      .on(`GET ${PULL}`, pullRequest({ reviewers: [account(BOT, "app_user")] }))
      .on(`PUT ${PULL}`, pullRequest());
    const built = host(transport);
    await built.reviews.requestReview(PR, [BOT.toUpperCase()]);
    assert.deepEqual(posts(transport), []);
    await built.reviews.requestReview(PR, [BOB, BOT]);
    assert.deepEqual(transport.bodies(`PUT ${PULL}`), [
      { title: "Add a widget", reviewers: [{ uuid: BOT }, { uuid: BOB }] },
    ]);
  });
});

describe("bitbucket comments and threads", () => {
  it("posts a comment, a reply and an inline comment with the documented bodies", async () => {
    const transport = new StubTransport().on(`POST ${PULL}/comments`, withStatus(201, comment(60)));
    const built = host(transport);
    const posted = await built.comments.post({ kind: "pr", ...PR }, "Done.", { as: "operator" });
    assert.equal(posted.id, "60");
    assert.equal(transport.requests.at(-1)?.identity, "operator");
    await built.threads.reply(PR, "12", "Fixed in the last commit.");
    assert.equal(await built.threads.open(PR, { path: "src/a.ts", line: 4 }, "Check this."), "60");
    assert.deepEqual(transport.bodies(`POST ${PULL}/comments`), [
      { content: { raw: "Done." } },
      { content: { raw: "Fixed in the last commit." }, parent: { id: 12 } },
      { content: { raw: "Check this." }, inline: { path: "src/a.ts", to: 4 } },
    ]);
    await assert.rejects(built.threads.reply(PR, "12/resolve", "x"), rejectsWith("validation"));
    await assert.rejects(
      built.comments.post({ kind: "issue", repo: REPO, number: 1 }, "x"),
      rejectsWith("unsupported"),
    );
  });

  it("resolves and reopens a thread only when its state differs", async () => {
    const open = comment(12, { inline: { path: "src/a.ts", to: 4 } });
    const done = { ...open, resolution: { type: "comment_resolution" } };
    const transport = new StubTransport()
      .on(`GET ${PULL}/comments/12`, open, done, done, open, open)
      .on(`POST ${PULL}/comments/12/resolve`, {}, new HostError("conflict", "HTTP 409", 409))
      .on(`DELETE ${PULL}/comments/12/resolve`, withStatus(204));
    const built = host(transport);
    await built.threads.setResolved(PR, "12", true);
    await built.threads.setResolved(PR, "12", true);
    await built.threads.setResolved(PR, "12", false);
    await built.threads.setResolved(PR, "12", false);
    assert.deepEqual(posts(transport), [
      `POST ${PULL}/comments/12/resolve`,
      `DELETE ${PULL}/comments/12/resolve`,
    ]);
    // A concurrent resolve answers 409: the wanted state holds, so it is not an error.
    await built.threads.setResolved(PR, "12", true);
  });
});

describe("bitbucket pull request and repository writes", () => {
  it("creates a pull request from branch names", async () => {
    const transport = new StubTransport().on(
      `POST ${BASE}/pullrequests`,
      withStatus(201, pullRequest({ draft: true })),
    );
    const created = await host(transport).prs.create(REPO, {
      head: "feature/widget",
      base: "main",
      title: "Add a widget",
      body: "Adds the widget.",
      draft: true,
    });
    assert.equal(created.headSha, HEAD);
    assert.equal(created.draft, true);
    assert.deepEqual(transport.bodies(`POST ${BASE}/pullrequests`), [
      {
        title: "Add a widget",
        description: "Adds the widget.",
        source: { branch: { name: "feature/widget" } },
        destination: { branch: { name: "main" } },
        draft: true,
      },
    ]);
  });

  it("updates only an open pull request and always sends the title", async () => {
    const transport = new StubTransport()
      .on(`GET ${PULL}`, pullRequest(), pullRequest(), pullRequest({ state: "MERGED" }))
      .on(`PUT ${PULL}`, pullRequest());
    const built = host(transport);
    await built.prs.update(PR, { body: "New text.", baseBranch: "release" });
    await built.prs.setDraft(PR, true);
    assert.deepEqual(transport.bodies(`PUT ${PULL}`), [
      {
        title: "Add a widget",
        description: "New text.",
        destination: { branch: { name: "release" } },
      },
      { title: "Add a widget", draft: true },
    ]);
    await assert.rejects(built.prs.update(PR, { title: "x" }), rejectsWith("validation"));
  });

  it("deletes a branch and treats a missing one as done", async () => {
    const transport = new StubTransport()
      .on(`GET ${BASE}/refs/branches/feature/widget`, { target: { hash: HEAD } })
      .on(`GET ${BASE}/refs/branches/moved`, { target: { hash: "d".repeat(40) } })
      .on(`GET ${BASE}/refs/branches/locked`, { target: { hash: HEAD } })
      .on(`GET ${BASE}/refs/branches/gone`, new HostError("not_found", "HTTP 404", 404))
      .on(`DELETE ${BASE}/refs/branches/feature/widget`, withStatus(204))
      .on(`DELETE ${BASE}/refs/branches/gone`, new HostError("not_found", "HTTP 404", 404))
      .on(`DELETE ${BASE}/refs/branches/locked`, new HostError("forbidden", "HTTP 403", 403));
    const built = host(transport);
    await built.repo.deleteBranch(REPO, "feature/widget", HEAD);
    await built.repo.deleteBranch(REPO, "gone", HEAD);
    await assert.rejects(built.repo.deleteBranch(REPO, "moved", HEAD), rejectsWith("head_moved"));
    await assert.rejects(built.repo.deleteBranch(REPO, "locked", HEAD), rejectsWith("forbidden"));
  });

  it("publishes a build status by key at a full commit id", async () => {
    const route = `POST ${BASE}/commit/${HEAD}/statuses/build`;
    const transport = new StubTransport().on(route, withStatus(201, {}));
    const built = host(transport);
    const status = {
      key: "hail/gate",
      state: "SUCCESSFUL",
      url: "https://hail.example/threads/7",
      description: "Ready to merge",
      refname: "feature/widget",
    } as const;
    await built.checks.publish(REPO, HEAD, status);
    assert.deepEqual(transport.bodies(route), [status]);
    await assert.rejects(built.checks.publish(REPO, HEAD_SHORT, status), rejectsWith("validation"));
    await assert.rejects(
      built.checks.publish(REPO, HEAD, { ...status, url: "javascript:alert(1)" }),
      rejectsWith("validation"),
    );
  });

  it("keeps ALICE out of the bot's positions", async () => {
    const transport = new StubTransport()
      .on(
        `GET ${PULL}`,
        pullRequest({ participants: [{ user: account(ALICE), state: "approved" }] }),
      )
      .on(`POST ${PULL}/approve`, {});
    await host(transport).reviews.approve(PR, "", { expectedHead: HEAD });
    assert.deepEqual(posts(transport), [`POST ${PULL}/approve`]);
  });
});
