import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AdoWebhookSource,
  organizationFromBaseUrl,
} from "../../../src/forge/azure-devops/webhook.js";
import { prNumberFromRef, threadIdFromHref } from "../../../src/forge/azure-devops/webhook.js";
import type { AdoWebhookConfig } from "../../../src/forge/azure-devops/webhook.js";
import { HostError, deliveryOf, jobOf } from "../../../src/forge/types.js";
import { ALICE, BOB, HEAD } from "./support.js";

const SECRET = "an-invented-header-secret";
const config: AdoWebhookConfig = {
  forgeId: "ado",
  defaultForgeId: "main",
  secrets: { header: { name: "x-hail-hook-secret", value: SECRET } },
  loginSource: "unique-name",
};
const source = new AdoWebhookSource(config);
const EVENT_ID = "e0e00000-0000-4000-8000-00000000000e";
const KEY = "octo-org/widgets-project/widgets#7@ado";

const repository = { id: "r1", name: "widgets", project: { id: "p1", name: "widgets-project" } };
const containers = { account: { id: "acct", baseUrl: "https://ado.example/octo-org/" } };

function pr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repository,
    pullRequestId: 7,
    status: "active",
    createdBy: ALICE,
    sourceRefName: "refs/heads/feature/widget",
    targetRefName: "refs/heads/main",
    mergeStatus: "succeeded",
    lastMergeSourceCommit: { commitId: HEAD },
    ...overrides,
  };
}

function body(
  eventType: string,
  resource: unknown,
  extra: Record<string, unknown> = {},
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      id: EVENT_ID,
      eventType,
      publisherId: "tfs",
      resource,
      resourceContainers: containers,
      ...extra,
    }),
  );
}

const isValidation = (err: unknown): boolean =>
  err instanceof HostError && err.kind === "validation";

describe("azure devops webhook source", () => {
  it("verifies from headers alone and refuses to be built without a secret", () => {
    const raw = body("git.pullrequest.created", pr());
    assert.equal(source.verify(raw, { "x-hail-hook-secret": SECRET }), true);
    assert.equal(source.verify(raw, { "x-hail-hook-secret": "wrong" }), false);
    assert.equal(source.verify(raw, {}), false);
    assert.throws(() => new AdoWebhookSource({ ...config, secrets: {} }), TypeError);
  });

  it("normalises a created pull request", () => {
    const event = source.parse(body("git.pullrequest.created", pr()), {});
    assert.deepEqual(event, {
      deliveryId: `ado:${EVENT_ID}`,
      event: "git.pullrequest.created",
      action: "created",
      kind: "pr.opened",
      repo: { forgeId: "ado", slug: "octo-org/widgets-project/widgets" },
      threadKey: KEY,
      concurrencyKey: KEY,
      dedupeKey: `${KEY}:pr.opened`,
      payload: {
        pr: 7,
        headSha: HEAD,
        headBranch: "feature/widget",
        baseBranch: "main",
        author: "alice",
        authorId: ALICE.id,
      },
    });
    assert.ok(event);
    assert.equal(jobOf(event).threadKey, KEY);
    assert.equal(deliveryOf(event).deliveryId, `ado:${EVENT_ID}`);
  });

  it("leaves the forge id off keys and delivery ids on the default forge", () => {
    const local = new AdoWebhookSource({ ...config, defaultForgeId: "ado" });
    const event = local.parse(body("git.pullrequest.created", pr()), {});
    assert.equal(event?.deliveryId, EVENT_ID);
    assert.equal(event?.threadKey, "octo-org/widgets-project/widgets#7");
  });

  it("treats an update of an open pull request as a new head by default", () => {
    const event = source.parse(body("git.pullrequest.updated", pr()), {});
    assert.equal(event?.kind, "pr.synchronize");
    assert.equal(event?.dedupeKey, `${KEY}:pr.synchronize`);
    assert.equal(event?.payload.headSha, HEAD);
    assert.equal(event?.payload.author, undefined);
  });

  it("uses the subscription's hint header to tell updates apart", () => {
    const hinted = (hint: string) =>
      source.parse(body("git.pullrequest.updated", pr()), { "x-hail-notification-type": hint });
    assert.equal(hinted("push")?.kind, "pr.synchronize");
    assert.equal(hinted("reviewers")?.kind, "pr.edited");
    assert.equal(hinted("status")?.kind, "pr.edited");
    const vote = hinted(" Vote ");
    assert.equal(vote?.kind, "review");
    assert.equal(vote?.dedupeKey, `${KEY}:review:${EVENT_ID}`);
    assert.equal(hinted("something-else")?.kind, "pr.synchronize");
    assert.equal(hinted("constructor")?.kind, "pr.synchronize");
  });

  it("reports completed and abandoned pull requests as closed, whatever the hint says", () => {
    const completed = source.parse(body("git.pullrequest.updated", pr({ status: "completed" })), {
      "x-hail-notification-type": "push",
    });
    assert.equal(completed?.kind, "pr.closed");
    assert.equal(completed?.payload.merged, true);
    assert.equal(completed?.dedupeKey, `${KEY}:pr.closed`);
    const abandoned = source.parse(
      body("git.pullrequest.updated", pr({ status: "abandoned" })),
      {},
    );
    assert.equal(abandoned?.kind, "pr.closed");
    assert.equal(abandoned?.payload.merged, false);
  });

  it("acts on a merge attempt only when it completed the pull request", () => {
    const merged = source.parse(body("git.pullrequest.merged", pr({ status: "completed" })), {});
    assert.equal(merged?.kind, "pr.closed");
    assert.equal(merged?.payload.merged, true);
    assert.equal(
      source.parse(body("git.pullrequest.merged", pr({ mergeStatus: "conflicts" })), {}),
      null,
    );
  });

  it("normalises a comment with a thread-scoped id and keeps its text as data", () => {
    const comment = {
      id: 2,
      parentCommentId: 1,
      author: BOB,
      content: "bot:fix\r\nplease",
      publishedDate: "2026-03-01T11:00:00Z",
      lastUpdatedDate: "2026-03-01T11:05:00Z",
      _links: {
        threads: {
          href: "https://ado.example/octo-org/_apis/git/repositories/r1/pullRequests/7/threads/5",
        },
      },
    };
    const event = source.parse(
      body("ms.vss-code.git-pullrequest-comment-event", { comment, pullRequest: pr() }),
      {},
    );
    assert.equal(event?.kind, "comment");
    assert.equal(event?.dedupeKey, `${KEY}:comment:5-2`);
    assert.deepEqual(event?.payload, {
      pr: 7,
      headSha: HEAD,
      headBranch: "feature/widget",
      baseBranch: "main",
      commentId: "5-2",
      editVersion: "2026-03-01T11:05:00Z",
      author: "bob",
      authorId: BOB.id,
      body: "bot:fix\r\nplease",
    });
  });

  it("falls back to the event id when a comment does not link its thread", () => {
    const event = source.parse(
      body("ms.vss-code.git-pullrequest-comment-event", {
        comment: { id: 2, author: BOB },
        pullRequest: pr(),
      }),
      {},
    );
    assert.equal(event?.dedupeKey, `${KEY}:comment:${EVENT_ID}`);
    assert.equal(event?.payload.commentId, undefined);
  });

  it("normalises a branch push as a repository-level event keyed by ref", () => {
    const resource = {
      refUpdates: [
        { name: "refs/tags/v1", oldObjectId: "0".repeat(40), newObjectId: "c".repeat(40) },
        { name: "refs/heads/main", oldObjectId: "b".repeat(40), newObjectId: HEAD },
      ],
      pushedBy: ALICE,
      repository,
    };
    const event = source.parse(body("git.push", resource), {});
    assert.equal(event?.kind, "push");
    assert.equal(event?.threadKey, null);
    assert.equal(event?.concurrencyKey, "octo-org/widgets-project/widgets@ado");
    assert.equal(event?.dedupeKey, "octo-org/widgets-project/widgets@ado:push:refs/heads/main");
    assert.deepEqual(event?.payload, {
      ref: "refs/heads/main",
      sha: HEAD,
      author: "alice",
      authorId: ALICE.id,
    });
    assert.equal(
      source.parse(body("git.push", { ...resource, refUpdates: [resource.refUpdates[0]] }), {}),
      null,
    );
  });

  it("ties a completed pull request build to its thread and other builds to the repository", () => {
    const build = {
      id: 31,
      result: "failed",
      sourceBranch: "refs/pull/7/merge",
      sourceVersion: HEAD,
      definition: { id: 3, name: "widgets-ci" },
      project: { id: "p1", name: "widgets-project" },
      repository: { id: "r1", type: "TfsGit", name: "widgets" },
    };
    const event = source.parse(body("build.complete", build), {});
    assert.equal(event?.kind, "workflow_run");
    assert.equal(event?.threadKey, KEY);
    assert.equal(event?.dedupeKey, `${KEY}:workflow_run:31`);
    assert.deepEqual(event?.payload, {
      pr: 7,
      ref: "refs/pull/7/merge",
      sha: HEAD,
      checkName: "widgets-ci",
      conclusion: "failed",
    });
    const branchBuild = source.parse(
      body("build.complete", { ...build, sourceBranch: "refs/heads/main" }),
      {},
    );
    assert.equal(branchBuild?.threadKey, null);
    assert.equal(branchBuild?.dedupeKey, "octo-org/widgets-project/widgets@ado:workflow_run:31");
    const elsewhere = { ...build, repository: { id: "x", type: "GitHub", name: "widgets" } };
    assert.equal(source.parse(body("build.complete", elsewhere), {}), null);
  });

  it("encodes project and repository names into a valid slug", () => {
    const spaced = { ...repository, name: "web site", project: { id: "p1", name: "Widgets & Co" } };
    const event = source.parse(body("git.pullrequest.created", pr({ repository: spaced })), {});
    assert.equal(event?.repo.slug, "octo-org/Widgets%20%26%20Co/web%20site");
    assert.equal(event?.threadKey, "octo-org/Widgets%20%26%20Co/web%20site#7@ado");
  });

  it("ignores events it does not act on", () => {
    assert.equal(source.parse(body("workitem.created", { id: 5 }), {}), null);
  });

  it("rejects bodies the service would not send", () => {
    const bad: Uint8Array[] = [
      new TextEncoder().encode("not json"),
      new Uint8Array([0xff, 0xfe, 0x00]),
      new TextEncoder().encode("[]"),
      new TextEncoder().encode(JSON.stringify({ eventType: "git.push", resource: {} })),
      body("git.pullrequest.created", { pullRequestId: 7 }),
      body("git.pullrequest.created", pr({ pullRequestId: "7" })),
      body("git.pullrequest.created", pr(), { resourceContainers: {} }),
    ];
    for (const raw of bad) assert.throws(() => source.parse(raw, {}), isValidation);
  });

  it("takes the organization from configuration when given", () => {
    const pinned = new AdoWebhookSource({ ...config, organization: "octo-org" });
    const event = pinned.parse(
      body("git.pullrequest.created", pr(), { resourceContainers: {} }),
      {},
    );
    assert.equal(event?.repo.slug, "octo-org/widgets-project/widgets");
  });

  it("reads the organization, thread id and pull request ref from their documented forms", () => {
    assert.equal(organizationFromBaseUrl("https://ado.example/octo-org/"), "octo-org");
    assert.equal(organizationFromBaseUrl("https://octo-org.visualstudio.com/"), "octo-org");
    assert.equal(organizationFromBaseUrl("https://ado.example/"), null);
    assert.equal(organizationFromBaseUrl("not a url"), null);
    assert.equal(threadIdFromHref("https://ado.example/x/pullRequests/7/threads/5/comments/2"), 5);
    assert.equal(threadIdFromHref("https://ado.example/x/pullRequests/7"), null);
    assert.equal(prNumberFromRef("refs/pull/7/merge"), 7);
    assert.equal(prNumberFromRef("refs/heads/pull/7/merge"), null);
  });
});
