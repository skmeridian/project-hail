// One review reaches ingest by webhook and by polling. Both paths must spell
// its version alike (so the second arrival is a duplicate), and a dismissal,
// which keeps the submission time, must be a different version.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { processedEventKeyOf } from "../../../src/core/processedEvents.js";
import { signGitHubBody } from "../../../src/forge/github/signature.js";
import { createGitHubWebhookSource } from "../../../src/forge/github/webhook.js";
import { reviewEditVersion } from "../../../src/forge/reviewVersion.js";
import { jobOf } from "../../../src/forge/types.js";
import type { NormalisedEvent, Review } from "../../../src/forge/types.js";
import { diffRepo } from "../../../src/pipeline/poll/index.js";
import { DEFAULT_FORGE, SHA_A, at, observe, pull, review, seen } from "./support.js";
import { stored, widgets } from "./support.js";

const SECRET = "invented-webhook-secret";
const github = createGitHubWebhookSource({
  forgeId: DEFAULT_FORGE,
  defaultForgeId: DEFAULT_FORGE,
  secrets: [SECRET],
});

/** The review as a webhook delivery reports it. */
function byWebhook(action: "submitted" | "dismissed", state: string): NormalisedEvent {
  const raw = new TextEncoder().encode(
    JSON.stringify({
      action,
      review: {
        id: 4242,
        state,
        user: { login: "bob", id: 102 },
        body: "Looks right.",
        commit_id: SHA_A,
        // The webhook spells the time with an offset; the list API below with a Z.
        submitted_at: "2026-03-01T10:42:00+00:00",
      },
      pull_request: {
        number: 7,
        head: { ref: "feature/widget", sha: SHA_A },
        base: { ref: "main" },
      },
      repository: { full_name: widgets.slug },
      sender: { login: "bob", id: 102 },
    }),
  );
  const event = github.parse(raw, {
    "x-github-event": "pull_request_review",
    "x-github-delivery": "0b1c2d3e-0000-4000-8000-000000000009",
    "x-hub-signature-256": signGitHubBody(raw, SECRET),
  });
  assert.ok(event !== null);
  return event;
}

/** The same review as a poll of the reviews API finds it. */
function byPoll(state: Review["state"]): NormalisedEvent {
  const listed = review("4242", at(42), { state, body: "Looks right." });
  const before = stored(diffRepo(null, observe([seen(pull(7))], 20), DEFAULT_FORGE).cursor);
  const now = observe([seen(pull(7, { updatedAt: at(43) }), { reviews: [listed] })], 44);
  const result = diffRepo(before, now, DEFAULT_FORGE);
  const event = result.events.find((candidate) => candidate.kind === "review");
  assert.ok(event !== undefined);
  return event;
}

const keyOf = (event: NormalisedEvent) => processedEventKeyOf(jobOf(event));

describe("a review by webhook and by poll", () => {
  it("is one version on both paths", () => {
    const webhook = keyOf(byWebhook("submitted", "APPROVED"));
    assert.ok(webhook !== null);
    assert.deepEqual(keyOf(byPoll("approved")), webhook);
    assert.match(webhook.editVersion, /^approved:2026-03-01T10:42:00\.000Z:[0-9a-f]{16}$/u);
  });

  it("is a new version once dismissed, on both paths, with the submission time unchanged", () => {
    const approved = keyOf(byWebhook("submitted", "approved"));
    const dismissed = keyOf(byWebhook("dismissed", "dismissed"));
    assert.ok(approved !== null && dismissed !== null);
    assert.equal(dismissed.objectId, approved.objectId);
    assert.notEqual(dismissed.editVersion, approved.editVersion);
    assert.deepEqual(keyOf(byPoll("dismissed")), dismissed);
  });
});

describe("reviewEditVersion", () => {
  it("joins the state, one spelling of the time and a digest of the text", () => {
    const version = reviewEditVersion(" Approved ", "2026-03-01T10:42:00+00:00", "One\r\ntwo");
    assert.match(version ?? "", /^approved:2026-03-01T10:42:00\.000Z:[0-9a-f]{16}$/u);
    assert.equal(reviewEditVersion("approved", at(42), "One\ntwo"), version);
    assert.notEqual(reviewEditVersion("approved", at(42), "One\nthree"), version);
    // A forge that versions by a counter: kept as it is.
    assert.match(reviewEditVersion("approved", "17", "") ?? "", /^approved:17:/u);
  });

  it("has no version without a time", () => {
    assert.equal(reviewEditVersion("pending", undefined, ""), undefined);
    assert.equal(reviewEditVersion("pending", "  ", ""), undefined);
  });
});
