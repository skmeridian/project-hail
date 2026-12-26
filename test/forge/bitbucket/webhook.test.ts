import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { resolveBitbucketOptions } from "../../../src/forge/bitbucket/config.js";
import { createBitbucketWebhookSource } from "../../../src/forge/bitbucket/index.js";
import { verifyBitbucketSignature } from "../../../src/forge/bitbucket/index.js";
import { HostError, jobOf } from "../../../src/forge/types.js";
import type { NormalisedEvent } from "../../../src/forge/types.js";
import { ALICE, HEAD, HEAD_SHORT, account, comment, pullRequest, repository } from "./fixtures.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const SECRET = "invented webhook secret";
const sign = (body: Uint8Array, secret = SECRET): string =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

function source(forgeId = "bb", defaultForgeId = "main") {
  return createBitbucketWebhookSource(
    resolveBitbucketOptions({ forgeId, defaultForgeId, webhookSecret: SECRET }),
  );
}

function parse(event: string, body: unknown, hooks = source()): NormalisedEvent | null {
  return hooks.parse(bytes(JSON.stringify(body)), {
    "x-event-key": event,
    "x-request-uuid": "req-1",
  });
}

const envelope = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  actor: account(ALICE),
  repository: repository(),
  pullrequest: pullRequest(),
  ...extra,
});

describe("bitbucket webhook verification", () => {
  it("accepts the vector published in the Bitbucket webhook documentation", () => {
    assert.equal(
      verifyBitbucketSignature(
        bytes("Hello World!"),
        "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9",
        "It's a Secret to Everybody",
      ),
      true,
    );
  });

  it("verifies the raw bytes, so a re-serialised body fails", () => {
    const hooks = source();
    const raw = bytes('{"a": 1}');
    const header = { "x-hub-signature": sign(raw) };
    assert.equal(hooks.verify(raw, header), true);
    assert.equal(hooks.verify(bytes('{"a":1}'), header), false);
  });

  it("rejects a wrong secret, a missing header, another method and malformed values", () => {
    const hooks = source();
    const raw = bytes("{}");
    const hex = sign(raw).slice("sha256=".length);
    assert.equal(hooks.verify(raw, { "x-hub-signature": sign(raw, "other") }), false);
    assert.equal(hooks.verify(raw, {}), false);
    assert.equal(hooks.verify(raw, { "x-hub-signature": `sha1=${hex}` }), false);
    assert.equal(hooks.verify(raw, { "x-hub-signature": hex }), false);
    assert.equal(hooks.verify(raw, { "x-hub-signature": `sha256=${hex.slice(2)}` }), false);
    assert.equal(hooks.verify(raw, { "x-hub-signature": "sha256=zz" }), false);
  });

  it("rejects everything when no secret is configured", () => {
    const hooks = createBitbucketWebhookSource(
      resolveBitbucketOptions({ forgeId: "bb", defaultForgeId: "bb", webhookSecret: "" }),
    );
    const raw = bytes("{}");
    assert.equal(hooks.verify(raw, { "x-hub-signature": sign(raw, "") }), false);
  });
});

describe("bitbucket webhook normalisation", () => {
  it("maps a created pull request with a forge-suffixed thread key and prefixed delivery id", () => {
    const event = parse("pullrequest:created", envelope());
    assert.ok(event);
    assert.equal(event.kind, "pr.opened");
    assert.equal(event.threadKey, "octo-org/widgets#7@bb");
    assert.equal(event.concurrencyKey, "octo-org/widgets#7@bb");
    assert.equal(event.dedupeKey, "octo-org/widgets#7@bb:pr.opened");
    assert.equal(event.deliveryId, "bb:req-1");
    assert.deepEqual(event.payload, {
      pr: 7,
      headSha: HEAD_SHORT,
      headBranch: "feature/widget",
      baseBranch: "main",
      author: ALICE,
      authorId: ALICE.slice(1, -1),
    });
    assert.equal(jobOf(event).threadKey, "octo-org/widgets#7@bb");
  });

  it("keeps the legacy key form on the default forge", () => {
    const event = parse("pullrequest:updated", envelope(), source("bb", "bb"));
    assert.ok(event);
    assert.equal(event.kind, "pr.synchronize");
    assert.equal(event.dedupeKey, "octo-org/widgets#7:pr.synchronize");
    assert.equal(event.deliveryId, "req-1");
  });

  it("maps merged and declined to pr.closed with the merged flag", () => {
    const merged = parse("pullrequest:fulfilled", envelope());
    const declined = parse("pullrequest:rejected", envelope());
    assert.equal(merged?.kind, "pr.closed");
    assert.equal(merged?.payload.merged, true);
    assert.equal(declined?.payload.merged, false);
    assert.equal(merged?.dedupeKey, declined?.dedupeKey);
  });

  it("keys a review by account and position, since Bitbucket gives approvals no id", () => {
    const approved = parse("pullrequest:approved", envelope({ approval: {} }));
    const changes = parse("pullrequest:changes_request_created", envelope());
    const removed = parse("pullrequest:unapproved", envelope());
    const bare = "11111111-1111-4111-8111-111111111111";
    assert.equal(approved?.kind, "review");
    assert.equal(approved?.dedupeKey, `octo-org/widgets#7@bb:review:${bare}.approved`);
    assert.equal(approved?.payload.reviewState, "approved");
    assert.equal(changes?.payload.reviewState, "changes_requested");
    assert.equal(removed?.payload.reviewState, "dismissed");
  });

  it("keys a comment by its id and carries the body as untrusted data", () => {
    const body = envelope({ comment: comment(41, { content: { raw: "bot:fix" } }) });
    const created = parse("pullrequest:comment_created", body);
    assert.equal(created?.kind, "comment");
    assert.equal(created?.dedupeKey, "octo-org/widgets#7@bb:comment:41");
    assert.equal(created?.payload.commentId, "41");
    assert.equal(created?.payload.body, "bot:fix");
    const version = (times: Record<string, string>): unknown =>
      parse(
        "pullrequest:comment_updated",
        envelope({ comment: { id: 41, content: { raw: "bot:fix" }, ...times } }),
      )?.payload.editVersion;
    const made = "2026-01-02T00:00:00.000000+00:00";
    const changed = "2026-01-02T00:05:00.000000+00:00";
    assert.equal(version({ created_on: made, updated_on: changed }), changed);
    assert.equal(version({ created_on: made }), made);
    assert.equal(version({}), undefined);
    const resolved = parse("pullrequest:comment_resolved", body);
    assert.equal(resolved?.kind, "review");
    assert.equal(resolved?.action, "thread_resolved");
    assert.equal(resolved?.dedupeKey, "octo-org/widgets#7@bb:review:thread-41");
  });

  it("maps a build status to a repository-level check event keyed by commit", () => {
    const event = parse("repo:commit_status_updated", {
      actor: account(ALICE),
      repository: repository(),
      commit_status: {
        key: "build",
        name: "Build #3",
        state: "SUCCESSFUL",
        refname: "feature/widget",
        links: {
          commit: {
            href: `https://api.bitbucket.org/2.0/repositories/octo-org/widgets/commit/${HEAD}`,
          },
        },
      },
    });
    assert.ok(event);
    assert.equal(event.kind, "check_suite");
    assert.equal(event.threadKey, null);
    assert.equal(event.concurrencyKey, "octo-org/widgets@bb");
    assert.equal(event.dedupeKey, `octo-org/widgets@bb:check_suite:${HEAD}`);
    assert.deepEqual(event.payload, {
      sha: HEAD,
      checkName: "build",
      conclusion: "SUCCESSFUL",
      ref: "feature/widget",
    });
  });
  it("reads a commit id of 64 digits, and none of a length between", () => {
    const update = (sha: string): unknown =>
      parse("repo:commit_status_updated", {
        actor: account(ALICE),
        repository: repository(),
        commit_status: {
          ...{ key: "build", name: "Build #3", state: "SUCCESSFUL", refname: "feature/widget" },
          links: { commit: { href: `https://api.bitbucket.org/2.0/x/y/z/commit/${sha}` } },
        },
      })?.payload["sha"];
    assert.equal(update("ab".repeat(32)), "ab".repeat(32));
    assert.throws(() => update("ab".repeat(25)));
  });

  it("maps a push to the first surviving branch and ignores a pure deletion", () => {
    const change = { new: { type: "branch", name: "main", target: { hash: HEAD } }, old: null };
    const push = parse("repo:push", {
      actor: account(ALICE),
      repository: repository(),
      push: { changes: [{ new: null, old: { type: "branch", name: "gone" } }, change] },
    });
    assert.equal(push?.kind, "push");
    assert.equal(push?.dedupeKey, "octo-org/widgets@bb:push:refs/heads/main");
    assert.equal(push?.payload.sha, HEAD);
    const deletion = parse("repo:push", {
      repository: repository(),
      push: { changes: [{ new: null, old: { type: "branch", name: "gone" } }] },
    });
    assert.equal(deletion, null);
  });

  it("returns null for events Hail does not act on", () => {
    assert.equal(parse("repo:fork", envelope()), null);
    assert.equal(parse("pullrequest:comment_deleted", envelope({ comment: comment(1) })), null);
    assert.equal(parse("issue:created", envelope()), null);
  });

  it("accepts a CRLF-formatted body", () => {
    const raw = bytes(JSON.stringify(envelope(), null, 2).replaceAll("\n", "\r\n"));
    const event = source().parse(raw, {
      "x-event-key": "pullrequest:created",
      "x-request-uuid": "r",
    });
    assert.equal(event?.kind, "pr.opened");
  });

  it("throws validation for a body Bitbucket would not send", () => {
    const hooks = source();
    const headers = { "x-event-key": "pullrequest:created", "x-request-uuid": "r" };
    const bad = (raw: Uint8Array, h: Record<string, string> = headers): void => {
      assert.throws(
        () => hooks.parse(raw, h),
        (err) => err instanceof HostError && err.kind === "validation",
      );
    };
    bad(bytes("not json"));
    bad(new Uint8Array([0xff, 0xfe]));
    bad(bytes("[]"));
    bad(bytes(JSON.stringify(envelope())), { "x-event-key": "pullrequest:created" });
    bad(bytes(JSON.stringify(envelope({ pullrequest: pullRequest({ id: "7" }) }))));
    bad(bytes(JSON.stringify(envelope({ repository: repository("a/b/c") }))));
    bad(bytes(JSON.stringify(envelope({ repository: repository("octo-org/wid:gets#1") }))));
  });
});
