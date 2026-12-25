import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseGitLabWebhook } from "../../../src/forge/gitlab/webhookParse.js";
import { HostError, jobOf } from "../../../src/forge/types.js";
import type { NormalisedEvent } from "../../../src/forge/types.js";
import { SHA_A, SHA_B } from "./fixtures.js";

const other = { forgeId: "gl", defaultForgeId: "main" };
const dflt = { forgeId: "gl", defaultForgeId: "gl" };
const project = { id: 31, path_with_namespace: "octo-group/tools/widgets" };
const SLUG = "octo-group/tools/widgets";

function parse(
  event: string,
  body: unknown,
  context = other,
  headers: Record<string, string> = { "idempotency-key": "d-1" },
): NormalisedEvent | null {
  const raw = new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
  return parseGitLabWebhook(raw, { "x-gitlab-event": event, ...headers }, context);
}

function mrEvent(action: string, attrs: object = {}, extra: object = {}): object {
  return {
    object_kind: "merge_request",
    user: { username: "alice" },
    project,
    object_attributes: {
      iid: 7,
      action,
      source_branch: "feature/widget",
      target_branch: "main",
      last_commit: { id: SHA_A },
      ...attrs,
    },
    ...extra,
  };
}

describe("gitlab webhook parse: merge request events", () => {
  it("maps lifecycle actions to pr kinds with state-shaped dedupe keys", () => {
    const cases = [
      ["open", "pr.opened"],
      ["reopen", "pr.reopened"],
      ["close", "pr.closed"],
      ["merge", "pr.closed"],
    ] as const;
    for (const [action, kind] of cases) {
      const event = parse("Merge Request Hook", mrEvent(action));
      assert.equal(event?.kind, kind);
      assert.equal(event?.threadKey, `${SLUG}#7@gl`);
      assert.equal(event?.concurrencyKey, `${SLUG}#7@gl`);
      assert.equal(event?.dedupeKey, `${SLUG}#7@gl:${kind}`);
      assert.equal(event?.payload.headSha, SHA_A);
    }
    assert.equal(parse("Merge Request Hook", mrEvent("merge"))?.payload.merged, true);
    assert.equal(parse("Merge Request Hook", mrEvent("close"))?.payload.merged, false);
  });

  it("uses the legacy thread key and an unprefixed delivery id on the default forge", () => {
    const event = parse("Merge Request Hook", mrEvent("open"), dflt);
    assert.equal(event?.threadKey, `${SLUG}#7`);
    assert.equal(event?.deliveryId, "d-1");
    assert.deepEqual(event?.repo, { forgeId: "gl", slug: SLUG });
    assert.equal(parse("Merge Request Hook", mrEvent("open"))?.deliveryId, "gl:d-1");
  });

  it("treats an update with oldrev as a new head, whatever else changed", () => {
    const changes = { labels: { previous: [], current: [{ title: "bot" }] } };
    const event = parse("Merge Request Hook", mrEvent("update", { oldrev: SHA_B }, { changes }));
    assert.equal(event?.kind, "pr.synchronize");
    assert.equal(event?.dedupeKey, `${SLUG}#7@gl:pr.synchronize`);
  });

  it("maps label changes, and any other update to pr.edited", () => {
    const added = {
      labels: { previous: [{ title: "a" }], current: [{ title: "a" }, { title: "bot" }] },
    };
    const removed = { labels: { previous: [{ title: "bot" }], current: [] } };
    const e1 = parse("Merge Request Hook", mrEvent("update", {}, { changes: added }));
    assert.deepEqual([e1?.kind, e1?.payload.label], ["pr.labeled", "bot"]);
    const e2 = parse("Merge Request Hook", mrEvent("update", {}, { changes: removed }));
    assert.deepEqual([e2?.kind, e2?.payload.label], ["pr.unlabeled", "bot"]);
    const e3 = parse("Merge Request Hook", mrEvent("update", {}, { changes: { title: {} } }));
    assert.equal(e3?.kind, "pr.edited");
  });

  it("maps one user's approval to a discrete review event and ignores the aggregate", () => {
    const event = parse("Merge Request Hook", mrEvent("approval"));
    assert.equal(event?.kind, "review");
    assert.equal(event?.payload.reviewState, "approved");
    assert.equal(event?.dedupeKey, `${SLUG}#7@gl:review:approval.alice.${SHA_A}`);
    assert.equal(
      parse("Merge Request Hook", mrEvent("unapproval"))?.payload.reviewState,
      "dismissed",
    );
    assert.equal(parse("Merge Request Hook", mrEvent("approved")), null);
    assert.equal(parse("Merge Request Hook", mrEvent("unapproved")), null);
  });
});

describe("gitlab webhook parse: notes, pipelines, pushes", () => {
  const noteBody = (attrs: object, extra: object = {}): object => ({
    object_kind: "note",
    user: { username: "bob" },
    project,
    object_attributes: { id: 501, note: "bot:fix", noteable_type: "MergeRequest", ...attrs },
    merge_request: { iid: 7, last_commit: { id: SHA_A } },
    ...extra,
  });

  it("maps a merge request note to a comment keyed by its id", () => {
    const event = parse("Note Hook", noteBody({ action: "create" }));
    assert.equal(event?.kind, "comment");
    assert.equal(event?.dedupeKey, `${SLUG}#7@gl:comment:501`);
    assert.deepEqual(event?.payload, {
      pr: 7,
      commentId: "501",
      body: "bot:fix",
      author: "bob",
      headSha: SHA_A,
    });
    assert.equal(jobOf(event).threadKey, `${SLUG}#7@gl`);
  });

  it("versions a note by its update time, and by its creation time when that is all there is", () => {
    const created = "2026-01-02T00:00:00.000Z";
    const updated = "2026-01-02T00:05:00.000Z";
    const version = (attrs: Record<string, unknown>): unknown =>
      parse("Note Hook", noteBody(attrs))?.payload.editVersion;
    assert.equal(version({ created_at: created, updated_at: updated }), updated);
    assert.equal(version({ created_at: created }), created);
    assert.equal(version({}), undefined);
  });

  it("ignores system notes and notes on anything but a merge request", () => {
    assert.equal(parse("Note Hook", noteBody({ system: true })), null);
    assert.equal(parse("Note Hook", noteBody({ noteable_type: "Issue" })), null);
    assert.equal(parse("Note Hook", noteBody({ noteable_type: "Commit" })), null);
  });

  it("maps a pipeline to workflow_run on the merge request thread, or the repository", () => {
    const attrs = { id: 88, sha: SHA_A, ref: "feature/widget", status: "failed" };
    const body = { object_kind: "pipeline", project, object_attributes: attrs };
    const onMr = parse("Pipeline Hook", { ...body, merge_request: { iid: 7 } });
    assert.equal(onMr?.kind, "workflow_run");
    assert.equal(onMr?.dedupeKey, `${SLUG}#7@gl:workflow_run:88`);
    assert.equal(onMr?.payload.conclusion, "failed");
    const bare = parse("Pipeline Hook", body);
    assert.equal(bare?.threadKey, null);
    assert.equal(bare?.concurrencyKey, `${SLUG}@gl`);
    assert.equal(bare?.dedupeKey, `${SLUG}@gl:workflow_run:88`);
  });

  it("maps a push to a repository-level event keyed by ref", () => {
    const body = {
      object_kind: "push",
      ref: "refs/heads/main",
      after: SHA_B,
      project,
      user_username: "alice",
    };
    const event = parse("Push Hook", body);
    assert.equal(event?.kind, "push");
    assert.equal(event?.dedupeKey, `${SLUG}@gl:push:refs/heads/main`);
    assert.deepEqual(event?.payload, {
      ref: "refs/heads/main",
      sha: SHA_B,
      headBranch: "main",
      author: "alice",
    });
  });

  it("returns null for events Hail does not act on", () => {
    for (const name of ["Job Hook", "Tag Push Hook", "Issue Hook", "Emoji Hook"]) {
      assert.equal(parse(name, { project }), null);
    }
  });
});

describe("gitlab webhook parse: delivery ids and bad input", () => {
  it("falls back to a digest of the body, stable across resends", () => {
    const a = parse("Merge Request Hook", mrEvent("open"), dflt, {});
    const b = parse("Merge Request Hook", mrEvent("open"), dflt, {});
    assert.match(a?.deliveryId ?? "", /^sha256-[0-9a-f]{64}$/u);
    assert.equal(a?.deliveryId, b?.deliveryId);
    const odd = parse("Merge Request Hook", mrEvent("open"), dflt, { "webhook-id": "has space" });
    assert.match(odd?.deliveryId ?? "", /^sha256-/u);
  });

  it("throws validation for a body GitLab would not send", () => {
    const invalid = (fn: () => unknown): void => {
      assert.throws(fn, (err) => err instanceof HostError && err.kind === "validation");
    };
    invalid(() => parse("Merge Request Hook", "not json"));
    invalid(() => parse("Merge Request Hook", "[]"));
    invalid(() => parse("Merge Request Hook", { project, object_attributes: { action: "open" } }));
    invalid(() => parse("Merge Request Hook", { ...mrEvent("open"), project: undefined }));
    const badSlug = { id: 1, path_with_namespace: "a b/c:d" };
    invalid(() => parse("Merge Request Hook", { ...mrEvent("open"), project: badSlug }));
    invalid(() => parse("Merge Request Hook", mrEvent("open", { iid: 0 })));
    const raw = new TextEncoder().encode("{}");
    invalid(() => parseGitLabWebhook(raw, {}, other));
  });
});
