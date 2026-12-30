import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GITHUB_WEBHOOK_EVENTS } from "../../../src/forge/github/events.js";
import { signGitHubBody } from "../../../src/forge/github/signature.js";
import { createGitHubWebhookSource } from "../../../src/forge/github/webhook.js";
import { deliveryOf, isHostError, jobOf } from "../../../src/forge/types.js";
import type { NormalisedEvent, WebhookSource } from "../../../src/forge/types.js";
import { HEAD, OTHER, ZERO } from "./webhookFixtures.js";
import { checkSuiteBody, issueCommentBody, pullRequestBody } from "./webhookFixtures.js";
import { pushBody, reviewBody, workflowRunBody } from "./webhookFixtures.js";

const SECRET = "invented-webhook-secret";
const source = createGitHubWebhookSource({
  forgeId: "github",
  defaultForgeId: "github",
  secrets: [SECRET],
});

const encode = (body: unknown): Uint8Array =>
  new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));

function headers(
  event: string,
  raw: Uint8Array,
  delivery = "0b1c2d3e-0000-4000-8000-000000000001",
) {
  return {
    "x-github-event": event,
    "x-github-delivery": delivery,
    "x-hub-signature-256": signGitHubBody(raw, SECRET),
  };
}

function parse(event: string, body: unknown, from: WebhookSource = source): NormalisedEvent | null {
  const raw = encode(body);
  const head = headers(event, raw);
  assert.equal(from.verify(raw, head), true);
  return from.parse(raw, head);
}

function parsed(event: string, body: unknown, from: WebhookSource = source): NormalisedEvent {
  const result = parse(event, body, from);
  assert.ok(result !== null, `${event} should produce an event`);
  return result;
}

const rejects = (fn: () => unknown): void => {
  assert.throws(fn, (err) => isHostError(err, "validation"));
};

describe("GitHub webhook source: verify", () => {
  it("accepts a correctly signed body and rejects a tampered one", () => {
    const raw = encode(pullRequestBody("opened"));
    const head = headers("pull_request", raw);
    assert.equal(source.verify(raw, head), true);
    const tampered = encode(pullRequestBody("closed"));
    assert.equal(source.verify(tampered, head), false);
  });

  it("rejects a request with no signature header", () => {
    const raw = encode(pullRequestBody("opened"));
    assert.equal(source.verify(raw, { "x-github-event": "pull_request" }), false);
  });

  it("refuses to be built without a usable secret", () => {
    for (const secrets of [[], [""]]) {
      assert.throws(
        () => createGitHubWebhookSource({ forgeId: "github", defaultForgeId: "github", secrets }),
        TypeError,
      );
    }
  });
});

describe("GitHub webhook source: pull_request", () => {
  it("finds nothing for an event or an action named like a property every object has", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      assert.equal(parse(name, pullRequestBody("opened")), null, name);
      assert.equal(parse("pull_request", pullRequestBody(name)), null, name);
    }
  });

  it("maps a new head to a state-shaped job on the thread", () => {
    const event = parsed("pull_request", pullRequestBody("synchronize"));
    assert.equal(event.kind, "pr.synchronize");
    assert.equal(event.action, "synchronize");
    assert.equal(event.threadKey, "octo-org/widgets#7");
    assert.equal(event.concurrencyKey, "octo-org/widgets#7");
    assert.equal(event.dedupeKey, "octo-org/widgets#7:pr.synchronize");
    assert.deepEqual(event.repo, { forgeId: "github", slug: "octo-org/widgets" });
    const named = { repository: { full_name: "octo-org/widgets", id: 11 } };
    const known = parsed("pull_request", pullRequestBody("synchronize", named));
    assert.equal(known.repo.id, "11", "a renamed repository is known by its id");
    assert.deepEqual(event.payload, {
      pr: 7,
      headSha: HEAD,
      headBranch: "feature/widget",
      baseBranch: "main",
      author: "bob",
      authorId: "102",
    });
  });

  it("maps each handled action to its job kind", () => {
    const expected: Record<string, string> = {
      opened: "octo-org/widgets#7:pr.opened",
      ready_for_review: "octo-org/widgets#7:pr.opened",
      closed: "octo-org/widgets#7:pr.closed",
      reopened: "octo-org/widgets#7:pr.reopened",
      edited: "octo-org/widgets#7:pr.edited",
      labeled: "octo-org/widgets#7:pr.labeled",
      unlabeled: "octo-org/widgets#7:pr.unlabeled",
      enqueued: "octo-org/widgets#7:pr.edited:merge-queue",
      dequeued: "octo-org/widgets#7:pr.edited:merge-queue",
    };
    for (const [action, key] of Object.entries(expected)) {
      const event = parsed("pull_request", pullRequestBody(action));
      assert.equal(event.dedupeKey, key, action);
      assert.equal(event.action, action);
    }
  });

  it("keeps the label, the merged flag and the dequeue reason", () => {
    const labeled = parsed("pull_request", pullRequestBody("labeled", { label: { name: "bot" } }));
    assert.equal(labeled.payload.label, "bot");
    const closed = pullRequestBody("closed") as { pull_request: { merged: boolean } };
    closed.pull_request.merged = true;
    assert.equal(parsed("pull_request", closed).payload.merged, true);
    const dequeued = parsed("pull_request", pullRequestBody("dequeued", { reason: "CI_FAILURE" }));
    assert.equal(dequeued.payload.conclusion, "CI_FAILURE");
    assert.equal(parsed("pull_request", pullRequestBody("opened")).payload.merged, undefined);
  });

  it("ignores actions that drive nothing", () => {
    for (const action of ["assigned", "review_requested", "converted_to_draft", "locked"]) {
      assert.equal(parse("pull_request", pullRequestBody(action)), null, action);
    }
  });

  it("rejects a head that is not a full commit id", () => {
    const body = pullRequestBody("opened") as { pull_request: { head: { sha: string } } };
    body.pull_request.head.sha = "abc123";
    rejects(() => parse("pull_request", body));
  });
});

describe("GitHub webhook source: comments and reviews", () => {
  it("maps a pull request comment to a discrete job keyed by comment id", () => {
    const event = parsed("issue_comment", issueCommentBody("created"));
    assert.equal(event.kind, "comment");
    assert.equal(event.dedupeKey, "octo-org/widgets#7:comment:9001");
    assert.deepEqual(event.payload, {
      pr: 7,
      commentId: "9001",
      author: "alice",
      authorId: "101",
      body: "bot:review\r\nplease",
    });
  });

  it("keeps an edited comment on the same key and attributes it to the comment author", () => {
    const body = issueCommentBody("edited", { sender: { login: "bob", id: 102 } });
    const event = parsed("issue_comment", body);
    assert.equal(event.dedupeKey, "octo-org/widgets#7:comment:9001");
    assert.equal(event.action, "edited");
    assert.equal(event.payload.author, "alice");
    assert.equal(event.payload.authorId, "101");
  });

  it("carries the stable account id next to the login, both from the same account", () => {
    // The comment's author was deleted: the sender is the hint, login and id together.
    const orphan = issueCommentBody("created", { comment: { id: 9001, user: null, body: "x" } });
    const event = parsed("issue_comment", orphan);
    assert.equal(event.payload.author, "alice");
    assert.equal(event.payload.authorId, "101");
    // A payload without an id yields no id rather than someone else's.
    const noId = issueCommentBody("created", {
      comment: { id: 9001, user: { login: "carol" }, body: "x" },
    });
    assert.equal(parsed("issue_comment", noId).payload.author, "carol");
    assert.equal(parsed("issue_comment", noId).payload.authorId, undefined);
  });

  it("reports the version of a comment and of a review from the forge's own times", () => {
    const comment = {
      id: 9001,
      user: { login: "alice", id: 101 },
      body: "bot:review",
      created_at: "2026-03-01T10:31:00Z",
    };
    const fresh = parsed("issue_comment", issueCommentBody("created", { comment }));
    assert.equal(fresh.payload.editVersion, "2026-03-01T10:31:00Z");
    const edited = parsed(
      "issue_comment",
      issueCommentBody("edited", { comment: { ...comment, updated_at: "2026-03-01T10:45:00Z" } }),
    );
    assert.equal(edited.payload.editVersion, "2026-03-01T10:45:00Z");
    // A payload without the times has no version; ingest then makes no version check.
    assert.equal(
      parsed("issue_comment", issueCommentBody("created")).payload.editVersion,
      undefined,
    );
  });

  it("ignores deleted comments, and a comment on a plain issue asks for a look at the issue", () => {
    const repository = { full_name: "octo-org/widgets", id: 1 };
    const onIssue = issueCommentBody("created", { issue: { number: 7 }, repository });
    assert.equal(parse("issue_comment", onIssue)?.kind, "run.build-look");
    assert.equal(parse("issue_comment", issueCommentBody("deleted")), null);
  });

  it("maps a submitted review to a discrete job keyed by review id", () => {
    const event = parsed("pull_request_review", reviewBody("submitted", "CHANGES_REQUESTED"));
    assert.equal(event.kind, "review");
    assert.equal(event.dedupeKey, "octo-org/widgets#7:review:4242");
    assert.deepEqual(event.payload, {
      pr: 7,
      reviewId: "4242",
      reviewState: "changes_requested",
      author: "bob",
      authorId: "102",
      body: "",
      headSha: HEAD,
      sha: OTHER,
    });
    assert.equal(parse("pull_request_review", reviewBody("edited", "commented")), null);
    assert.ok(parse("pull_request_review", reviewBody("dismissed", "dismissed")) !== null);
  });

  it("gives a dismissed review a new version although its submission time is unchanged", () => {
    const submitted_at = "2026-03-01T10:42:00Z";
    const approved = parsed(
      "pull_request_review",
      reviewBody("submitted", "approved", { submitted_at }),
    );
    const dismissed = parsed(
      "pull_request_review",
      reviewBody("dismissed", "dismissed", { submitted_at }),
    );
    assert.match(approved.payload.editVersion ?? "", /^approved:2026-03-01T10:42:00\.000Z:/u);
    assert.match(dismissed.payload.editVersion ?? "", /^dismissed:2026-03-01T10:42:00\.000Z:/u);
    assert.equal(dismissed.payload.reviewState, "dismissed");
    // Same review, so the same job key; only the version tells the two apart.
    assert.equal(dismissed.dedupeKey, approved.dedupeKey);
    // The state's letter case and the time's spelling do not make a version.
    const shouted = parsed(
      "pull_request_review",
      reviewBody("submitted", "APPROVED", { submitted_at: "2026-03-01T10:42:00.000+00:00" }),
    );
    assert.equal(shouted.payload.editVersion, approved.payload.editVersion);
    // No time, no version: ingest then makes no version check.
    assert.equal(
      parsed("pull_request_review", reviewBody("submitted", "approved")).payload.editVersion,
      undefined,
    );
  });
});

describe("GitHub webhook source: repository-level events", () => {
  it("keys a push by ref so the newest push to a ref wins", () => {
    const event = parsed("push", pushBody("refs/heads/main", HEAD));
    assert.equal(event.kind, "push");
    assert.equal(event.action, null);
    assert.equal(event.threadKey, null);
    assert.equal(event.concurrencyKey, "octo-org/widgets");
    assert.equal(event.dedupeKey, "octo-org/widgets:push:refs/heads/main");
    assert.deepEqual(event.payload, {
      ref: "refs/heads/main",
      sha: HEAD,
      author: "alice",
      authorId: "101",
    });
    assert.equal(parsed("push", pushBody("refs/heads/gone", ZERO)).payload.sha, ZERO);
  });

  it("keys completed checks by head commit", () => {
    const suite = parsed("check_suite", checkSuiteBody("completed"));
    assert.equal(suite.dedupeKey, `octo-org/widgets:check_suite:${HEAD}`);
    assert.equal(suite.payload.conclusion, "success");
    assert.equal(parse("check_suite", checkSuiteBody("requested")), null);

    const run = parsed("workflow_run", workflowRunBody("completed"));
    assert.equal(run.dedupeKey, `octo-org/widgets:workflow_run:${HEAD}`);
    assert.deepEqual(run.payload, {
      headSha: HEAD,
      headBranch: "feature/widget",
      conclusion: "failure",
      checkName: "ci",
    });
    assert.equal(parse("workflow_run", workflowRunBody("in_progress")), null);
  });

  it("returns null for ping and for events it does not subscribe to", () => {
    assert.equal(parse("ping", { zen: "Keep it simple.", hook_id: 1 }), null);
    assert.equal(
      parse("star", { action: "created", repository: { full_name: "octo-org/widgets" } }),
      null,
    );
    assert.deepEqual([...GITHUB_WEBHOOK_EVENTS].sort(), [
      "check_suite",
      "issue_comment",
      "issues",
      "pull_request",
      "pull_request_review",
      "push",
      "workflow_run",
    ]);
  });
});

describe("GitHub webhook source: duplicated headers", () => {
  it("refuses a signature, event or delivery header that was sent twice", () => {
    const raw = encode(pullRequestBody("opened"));
    const head = headers("pull_request", raw);
    const signature = head["x-hub-signature-256"] ?? "";
    assert.equal(source.verify(raw, head), true);
    assert.equal(
      source.verify(raw, { ...head, "x-hub-signature-256": `${signature}, ${signature}` }),
      false,
    );
    assert.throws(() => source.parse(raw, { ...head, "x-github-event": "pull_request, push" }));
  });
});

describe("GitHub webhook source: parse validation", () => {
  it("rejects a body that is not JSON, including a form-encoded one", () => {
    rejects(() => parse("pull_request", "payload=%7B%22action%22%3A%22opened%22%7D"));
    rejects(() => parse("pull_request", "{"));
  });

  it("rejects missing headers and a malformed delivery id", () => {
    const raw = encode(pullRequestBody("opened"));
    rejects(() => source.parse(raw, { "x-github-event": "pull_request" }));
    rejects(() => source.parse(raw, { "x-github-delivery": "abc" }));
    rejects(() => source.parse(raw, headers("pull_request", raw, "has space")));
    rejects(() => source.parse(raw, headers("pull_request", raw, "a:b")));
  });

  it("rejects a repository name that could forge another thread's key", () => {
    for (const name of [
      "octo-org/widgets#1",
      "octo-org/wid:gets",
      "widgets",
      "octo-org/wid gets",
    ]) {
      rejects(() =>
        parse("pull_request", pullRequestBody("opened", { repository: { full_name: name } })),
      );
    }
  });

  it("rejects a handled event that lacks a required field, without echoing values", () => {
    const body = pullRequestBody("opened", { number: "7; drop" });
    assert.throws(
      () => parse("pull_request", body),
      (err) => isHostError(err, "validation") && !err.message.includes("drop"),
    );
    rejects(() => parse("push", { repository: { full_name: "octo-org/widgets" }, after: HEAD }));
    rejects(() => parse("push", pushBody("refs/heads/has space", HEAD)));
  });
});

describe("GitHub webhook source: forge identity", () => {
  it("prefixes delivery ids and thread keys on a non-default forge only", () => {
    const other = createGitHubWebhookSource({
      forgeId: "ghe",
      defaultForgeId: "github",
      secrets: [SECRET],
    });
    const event = parsed("pull_request", pullRequestBody("opened"), other);
    assert.equal(event.deliveryId, "ghe:0b1c2d3e-0000-4000-8000-000000000001");
    assert.equal(event.threadKey, "octo-org/widgets#7@ghe");
    assert.equal(event.dedupeKey, "octo-org/widgets#7@ghe:pr.opened");
    const push = parsed("push", pushBody("refs/heads/main", HEAD), other);
    assert.equal(push.concurrencyKey, "octo-org/widgets@ghe");

    const plain = parsed("pull_request", pullRequestBody("opened"));
    assert.equal(plain.deliveryId, "0b1c2d3e-0000-4000-8000-000000000001");
  });

  it("flags events the bot caused itself, in any spelling of its login", () => {
    const own = createGitHubWebhookSource({
      forgeId: "github",
      defaultForgeId: "github",
      secrets: [SECRET],
      selfLogins: ["hail-bot[bot]"],
    });
    for (const login of ["hail-bot[bot]", "Hail-Bot", "hail-bot"]) {
      const body = pullRequestBody("labeled", { label: { name: "bot" }, sender: { login } });
      const event = parsed("pull_request", body, own);
      assert.equal(jobOf(event).payload["selfAuthored"], true, login);
    }
    const push = pushBody("refs/heads/feature/widget", HEAD) as { sender: { login: string } };
    push.sender.login = "hail-bot[bot]";
    assert.equal(jobOf(parsed("push", push, own)).payload["selfAuthored"], true);

    // A renamed bot account is still recognised by its stable id.
    const byId = createGitHubWebhookSource({
      forgeId: "github",
      defaultForgeId: "github",
      secrets: [SECRET],
      selfAccountIds: ["900"],
    });
    const renamed = pullRequestBody("labeled", { sender: { login: "renamed-bot[bot]", id: 900 } });
    assert.equal(jobOf(parsed("pull_request", renamed, byId)).payload["selfAuthored"], true);
    const other = pullRequestBody("labeled", { sender: { login: "hail-bot[bot]", id: 901 } });
    assert.equal("selfAuthored" in jobOf(parsed("pull_request", other, byId)).payload, false);

    const foreign = parsed("pull_request", pullRequestBody("labeled"), own);
    assert.equal("selfAuthored" in jobOf(foreign).payload, false);
    const unconfigured = parsed(
      "pull_request",
      pullRequestBody("labeled", { sender: { login: "hail-bot[bot]" } }),
    );
    assert.equal("selfAuthored" in jobOf(unconfigured).payload, false);
  });

  it("produces the job and delivery rows through the shared helpers", () => {
    const event = parsed("issue_comment", issueCommentBody("created"));
    const job = jobOf(event);
    assert.equal(job.threadKey, "octo-org/widgets#7");
    assert.equal(job.dedupeKey, event.dedupeKey);
    assert.equal(job.payload["action"], "created");
    assert.equal(deliveryOf(event).repo, "octo-org/widgets");
  });
});
