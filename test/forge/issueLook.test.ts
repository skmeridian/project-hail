import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BUILD_LOOK_INTAKE,
  issueLookEvent,
  MissingIssueRepositoryId,
} from "../../src/forge/issueLook.js";
import { normaliseGitHubEvent } from "../../src/forge/github/events.js";
import { signGitHubBody } from "../../src/forge/github/signature.js";
import { createGitHubWebhookSource } from "../../src/forge/github/webhook.js";
import { labelledIssueEvent } from "../../src/pipeline/poll/issues.js";
import { known, unread } from "../../src/forge/types.js";
import { MemoryIssueSource } from "../fakes/memoryIssueSource.js";

const repo = { forgeId: "github", slug: "octo-org/widgets", id: "1" };
const repository = { full_name: "octo-org/widgets", id: 1 };

function body(action: string, issue: Record<string, unknown> = { number: 7 }): unknown {
  return { action, issue, repository, sender: { login: "alice", id: 11 }, label: { name: "hail" } };
}

describe("issue intake", () => {
  it("is off, so a webhook and a poll do not become a job", () => {
    assert.equal(BUILD_LOOK_INTAKE, false);
    const input = {
      deliveryId: "delivery-1",
      event: "issues",
      action: "labeled",
      repo,
      defaultForgeId: "github",
      issue: 7,
      label: "hail",
    };
    assert.equal(issueLookEvent({ ...input, intake: false }), null);
    assert.equal(labelledIssueEvent(input), null);
    assert.equal(
      normaliseGitHubEvent({
        event: "issues",
        deliveryId: "delivery-1",
        body: body("labeled"),
        forgeId: "github",
        defaultForgeId: "github",
      }),
      null,
    );
    const raw = new TextEncoder().encode(JSON.stringify(body("labeled")));
    const source = createGitHubWebhookSource({
      forgeId: "github",
      defaultForgeId: "github",
      secrets: ["invented-webhook-secret"],
    });
    const headers = {
      "x-github-event": "issues",
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": signGitHubBody(raw, "invented-webhook-secret"),
    };
    assert.equal(source.verify(raw, headers), true);
    assert.equal(source.parse(raw, headers), null);
  });

  it("does not queue an issue when the immutable repository id is unknown", () => {
    assert.throws(
      () =>
        issueLookEvent({
          intake: true,
          deliveryId: "delivery-1",
          event: "poll",
          action: "labeled",
          repo: { forgeId: "github", slug: "octo-org/widgets" },
          defaultForgeId: "github",
          issue: 7,
        }),
      MissingIssueRepositoryId,
    );
  });

  it("turns issue lifecycle actions into one job per issue", () => {
    const actions = [
      "labeled",
      "unlabeled",
      "edited",
      "closed",
      "reopened",
      "deleted",
      "transferred",
    ] as const;
    const keys = actions.map((action) => {
      const event = normaliseGitHubEvent({
        event: "issues",
        deliveryId: "delivery-1",
        body: body(action),
        forgeId: "github",
        defaultForgeId: "github",
        buildLook: true,
      });
      assert.ok(event !== null, action);
      assert.equal(event.kind, "run.build-look");
      assert.equal(event.repo.id, "1");
      assert.equal(event.payload.pr, undefined);
      assert.equal(event.payload.issue, 7);
      return event.dedupeKey;
    });
    assert.deepEqual(
      keys,
      Array.from({ length: actions.length }, () => "issue:github@1#7:run.build-look"),
    );
    const labeled = normaliseGitHubEvent({
      event: "issues",
      deliveryId: "delivery-1",
      body: body("labeled"),
      forgeId: "github",
      defaultForgeId: "github",
      buildLook: true,
    });
    assert.equal(labeled?.payload.label, "hail");
    const polled = labelledIssueEvent({
      deliveryId: "poll-1",
      event: "poll",
      action: "labeled",
      repo,
      defaultForgeId: "github",
      issue: 7,
      label: "hail",
      intake: true,
    });
    assert.equal(polled?.dedupeKey, labeled?.dedupeKey);
    assert.equal(
      normaliseGitHubEvent({
        event: "issues",
        deliveryId: "delivery-1",
        body: body("opened"),
        forgeId: "github",
        defaultForgeId: "github",
        buildLook: true,
      }),
      null,
    );
    assert.equal(
      normaliseGitHubEvent({
        event: "issues",
        deliveryId: "delivery-1",
        body: body("labeled", { number: 7, pull_request: { url: "https://forge.example/pull/7" } }),
        forgeId: "github",
        defaultForgeId: "github",
        buildLook: true,
      }),
      null,
    );
  });

  it("looks at plain issue comments of every action, but not own comments or pull comments", () => {
    const comment = (action: string, pull = false) => ({
      action,
      issue: {
        number: 7,
        ...(pull ? { pull_request: { url: "https://forge.example/pull/7" } } : {}),
      },
      repository,
      sender: { login: "alice", id: 11 },
      comment: { id: 9, body: "plain text" },
    });
    for (const action of ["created", "edited", "deleted"]) {
      const event = normaliseGitHubEvent({
        event: "issue_comment",
        deliveryId: action,
        body: comment(action),
        forgeId: "github",
        defaultForgeId: "github",
        buildLook: true,
      });
      assert.equal(event?.kind, "run.build-look");
      assert.equal(event?.payload.issue, 7);
      assert.equal(event?.payload.body, undefined);
    }
    assert.equal(
      normaliseGitHubEvent({
        event: "issue_comment",
        deliveryId: "self",
        body: comment("created"),
        forgeId: "github",
        defaultForgeId: "github",
        selfAccountIds: new Set(["11"]),
        buildLook: true,
      }),
      null,
    );
    assert.equal(
      normaliseGitHubEvent({
        event: "issue_comment",
        deliveryId: "pull",
        body: comment("created", true),
        forgeId: "github",
        defaultForgeId: "github",
        buildLook: true,
      })?.kind,
      "comment",
    );
    assert.equal(
      normaliseGitHubEvent({
        event: "issue_comment",
        deliveryId: "off",
        body: comment("created"),
        forgeId: "github",
        defaultForgeId: "github",
      }),
      null,
    );
  });

  it("keeps an unread fact unread in the memory fake", async () => {
    const source = new MemoryIssueSource();
    source.put(
      { repo, number: 7 },
      {
        kind: "issue",
        issue: {
          repoId: repo.id,
          number: 7,
          authorId: known("7001"),
          title: "Widgets stick",
          body: unread(),
          state: "open",
          labels: known(["hail"]),
          titleTouch: { editorId: unread(), at: unread() },
          bodyTouch: { editorId: unread(), at: unread() },
          bodyEdits: unread(),
          titleRenames: unread(),
          applied: unread(),
          comments: [],
          commentsNext: known(null),
          blockedBy: known([3]),
          readReason: null,
        },
      },
    );
    const read = await source.read({ repo, number: 7 });
    assert.equal(read.kind, "issue");
    if (read.kind !== "issue") return;
    assert.equal(read.issue.body.known, false);
    assert.deepEqual(read.issue.blockedBy, { known: true, value: [3] });
    assert.deepEqual(await source.read({ repo, number: 8 }), { kind: "absent" });
  });
});
