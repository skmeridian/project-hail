import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ChecksInput, GateInputs } from "../../src/pipeline/gate/inputs.js";
import { onlyApprovalsMissing } from "../../src/pipeline/handlers/approvalNotice.js";
import { rateLimited, readable, unreadable } from "../../src/pipeline/types.js";
import type { PrSnapshot } from "../../src/pipeline/types.js";
import { buildProofPredicate } from "../../src/policy/index.js";
import { DEFAULT_GATE_CONFIG } from "../../src/pipeline/gate/index.js";
import { passingInputs } from "../pipeline/gate/fixtures.js";
import { approvalBy, HEAD, rolesOf, snapshot } from "./fixtures.js";

const BOTS = { ids: ["u-hail-bot[bot]"], logins: ["hail-bot[bot]"] };
const GREEN = { verdict: "green", results: "success" } as const;
const ON_TIP = { conflicts: "none", behindBase: false } as const;

function judge(
  open: GateInputs["buildOpen"] | readonly string[],
  checks: Partial<ChecksInput> = GREEN,
  over: Partial<PrSnapshot> = { mergeability: readable(ON_TIP) },
) {
  const inputs = passingInputs();
  const buildOpen = Array.isArray(open) ? readable(open as readonly string[]) : open;
  return buildProofPredicate(BOTS).check(snapshot(over), {
    config: DEFAULT_GATE_CONFIG,
    inputs: {
      ...{ ...inputs, checks: { ...inputs.checks, ...checks } },
      ...(buildOpen === undefined ? {} : { buildOpen: buildOpen as never }),
    },
  });
}
const reason = (answer: ReturnType<typeof judge>) =>
  answer === "pass" ? "pass" : `${answer.reason}:${answer.stop}`;
const approved = (at = HEAD, may: "yes" | "no" | "unread" = "yes"): Partial<PrSnapshot> => ({
  approval: readable({ state: "approved", approvers: [approvalBy("bob", at)] }),
  approverRoles: readable(rolesOf(["bob"], may)),
});

describe("buildProofPredicate", () => {
  it("asks nothing of a pull request that Hail did not build or that left nothing open", () => {
    const red = { verdict: "red", results: "other" } as const;
    assert.equal(judge(undefined, red, {}), "pass");
    assert.equal(judge([], red, {}), "pass");
  });

  it("lets the required checks settle a failure that is there without the change", () => {
    for (const kind of ["red-base", "known-failures"]) {
      assert.equal(judge([kind]), "pass", kind);
      const cases: [string, Partial<ChecksInput>, Partial<PrSnapshot>][] = [
        ["none is required", { verdict: "green", results: "none" }, {}],
        ["one was skipped", { verdict: "green", results: "other" }, {}],
        ["skipped until the queue", { verdict: "green", results: "success-or-queue" }, {}],
        ["not green", { verdict: "red", results: "success" }, {}],
        ["not said", { verdict: "green" }, {}],
        [
          "behind",
          GREEN,
          { mergeability: readable({ conflicts: "none", behindBase: true as const }) },
        ],
        ["base not known", GREEN, { mergeability: readable({ conflicts: "none" }) }],
        ["base not read", GREEN, { mergeability: unreadable() }],
      ];
      for (const [name, checks, over] of cases) {
        const answer = judge([kind], checks, { mergeability: readable(ON_TIP), ...over });
        assert.equal(reason(answer), "build-unproven:park", `${kind}: ${name}`);
      }
    }
  });

  it("takes a merge queue for the newest base, and there a check that runs only in it", () => {
    const queue = { mergeability: readable({ conflicts: "none", baseHasQueue: true } as const) };
    assert.equal(judge(["red-base"], GREEN, queue), "pass");
    const skipped = { verdict: "green", results: "success-or-queue" } as const;
    assert.equal(judge(["red-base"], skipped, queue), "pass");
    const other = { verdict: "green", results: "other" } as const;
    assert.equal(reason(judge(["red-base"], other, queue)), "build-unproven:park");
  });

  it("needs a person where no test proves the change, whatever the checks say", () => {
    for (const kind of ["not-proven", "unknown", "something-newer"]) {
      assert.equal(reason(judge([kind])), "build-unproven:park", kind);
      assert.equal(judge([kind], GREEN, approved()), "pass", kind);
    }
  });

  it("takes only the approval of this commit by a person who may approve", () => {
    const none = { results: "none" } as const;
    assert.equal(judge(["red-base"], none, approved()), "pass");
    const open = "build-unproven:park";
    assert.equal(reason(judge(["red-base"], none, approved("b".repeat(40)))), open);
    assert.equal(reason(judge(["red-base"], none, approved(HEAD, "no"))), open);
    assert.equal(
      reason(judge(["red-base"], none, approved(HEAD, "unread"))),
      "build-proof-approver-unread:wait",
    );
    const own = readable({
      state: "approved" as const,
      approvers: [approvalBy("hail-bot[bot]", HEAD)],
    });
    const roles = readable(rolesOf(["hail-bot[bot]"]));
    assert.equal(
      reason(judge(["red-base"], none, { approval: own, approverRoles: roles })),
      open,
      "Hail itself",
    );
  });

  it("waits for what could not be read, and says when a limit ends", () => {
    assert.equal(reason(judge(unreadable())), "build-proof-unread:wait");
    assert.equal(
      reason(judge(["not-proven"], GREEN, { approval: unreadable() })),
      "build-proof-unread:wait",
    );
    const at = new Date(5);
    for (const answer of [
      judge(rateLimited(at)),
      judge(["not-proven"], GREEN, { approval: rateLimited(at) }),
    ]) {
      assert.ok(answer !== "pass");
      assert.deepEqual([answer.reason, answer.retryAt], ["rate-limited", at]);
    }
  });

  it("names only what is still open, and asks once for each", () => {
    const answer = judge(["red-base", "not-proven", "not-proven"]);
    assert.ok(answer !== "pass");
    assert.deepEqual(answer.asks, [{ id: "build-proof:not-proven" }]);
    assert.doesNotMatch(answer.message, /required check/u);
    const clean = { outcome: "clean" } as never;
    const scans = { secrets: clean, vulnerabilities: clean, ask: null };
    assert.deepEqual(onlyApprovalsMissing([answer], scans), [answer]);
  });
});
