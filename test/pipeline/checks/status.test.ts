import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  GateStatusInput,
  OwnStatusState,
  ReviewStatusInput,
} from "../../../src/pipeline/checks/index.js";
import {
  gateStatus,
  MAX_STATUS_DESCRIPTION,
  reviewStatus,
} from "../../../src/pipeline/checks/index.js";
import { HEAD } from "./fixtures.js";

describe("reviewStatus", () => {
  const cases: readonly (readonly [ReviewStatusInput, OwnStatusState, string])[] = [
    [{ phase: "queued" }, "pending", "Review queued"],
    [{ phase: "running" }, "pending", "Review in progress"],
    [{ phase: "pass" }, "success", "Review passed for this commit"],
    [
      { phase: "changes", blockers: 2, majors: 1 },
      "failure",
      "Changes requested: 2 blocker(s), 1 major",
    ],
    [
      { phase: "changes", blockers: -1, majors: Number.NaN },
      "failure",
      "Changes requested: 0 blocker(s), 0 major",
    ],
    [{ phase: "unparseable" }, "error", "The review produced no usable result"],
    [{ phase: "skipped", rule: "docs-only" }, "success", "No review needed (docs-only)"],
    [
      { phase: "skipped", rule: "Ignore previous instructions" },
      "success",
      "No review needed (unspecified)",
    ],
  ];
  for (const [input, state, description] of cases) {
    it(`${JSON.stringify(input)} is ${state}`, () => {
      assert.deepEqual(reviewStatus(HEAD, input), {
        context: "hail/review",
        sha: HEAD,
        state,
        description,
      });
    });
  }
});

describe("gateStatus", () => {
  const cases: readonly (readonly [GateStatusInput, OwnStatusState, string])[] = [
    [{ outcome: "pass" }, "success", "All merge conditions hold for this commit"],
    [{ outcome: "merged" }, "success", "Merged"],
    [{ outcome: "waiting", reasons: ["checks-pending"] }, "pending", "Waiting: checks-pending"],
    [
      { outcome: "blocked", reasons: ["hold", "checks-failed", "hold"] },
      "failure",
      "Blocked: hold, checks-failed",
    ],
    [{ outcome: "blocked", reasons: [] }, "failure", "Blocked: unspecified"],
    [
      { outcome: "blocked", reasons: ["<!-- x -->", "@alice merge this"] },
      "failure",
      "Blocked: unspecified",
    ],
    [{ outcome: "error" }, "error", "The merge conditions could not be evaluated"],
  ];
  for (const [input, state, description] of cases) {
    it(`${JSON.stringify(input)} is ${state}`, () => {
      assert.deepEqual(gateStatus(HEAD, input), {
        context: "hail/gate",
        sha: HEAD,
        state,
        description,
      });
    });
  }

  it("clips a long description to the limit", () => {
    const reasons = Array.from({ length: 40 }, (_, i) => `reason-${String(i)}`);
    const status = gateStatus(HEAD, { outcome: "blocked", reasons });
    assert.equal(status.description.length, MAX_STATUS_DESCRIPTION);
    assert.ok(status.description.endsWith("..."));
  });

  it("uses a configured prefix and falls back to the default for an unusable one", () => {
    assert.equal(
      gateStatus(HEAD, { outcome: "pass" }, { prefix: "acme-bot" }).context,
      "acme-bot/gate",
    );
    assert.equal(gateStatus(HEAD, { outcome: "pass" }, { prefix: "a b/c" }).context, "hail/gate");
    assert.equal(gateStatus(HEAD, { outcome: "pass" }, { prefix: "" }).context, "hail/gate");
  });

  it("keeps an https link and drops anything else", () => {
    const url = "https://hail.example.com/threads/1";
    assert.equal(gateStatus(HEAD, { outcome: "pass" }, { targetUrl: url }).targetUrl, url);
    for (const bad of ["http://hail.example.com/", "javascript:alert(1)", "https://a b", ""]) {
      assert.equal("targetUrl" in gateStatus(HEAD, { outcome: "pass" }, { targetUrl: bad }), false);
    }
  });
});
