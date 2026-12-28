import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decideThreadResolution,
  identifySpecLines,
  judgeDecline,
  judgeFixClaim,
  judgeNoChange,
  specLineId,
} from "../../../src/pipeline/protocol/index.js";
import { WorkspaceTamperedError } from "../../../src/workspace/agentRepo.js";
import type {
  FixClaimObservation,
  FixClaimPolicy,
  SpecLine,
} from "../../../src/pipeline/protocol/index.js";
import type { FixClaimCheck } from "../../../src/pipeline/types.js";

const sha = "d".repeat(40);
const noTest = { finding: "F1", kind: "fixed", sha } as const;
const fileOnly = { ...noTest, test: "test/widgets/retry.test.ts" } as const;
const withTest = { ...fileOnly, testName: "retries once" } as const;
const lax: FixClaimPolicy = { requireTest: false, requireFailFirst: false };
const good: FixClaimObservation = {
  shaOnBranch: true,
  testExists: true,
  run: { kind: "passed", testsRun: 3, failedBefore: true },
};

/** A passing run of a test that failed, passed, or could not be told about before the fix. */
const before = (failedBefore: boolean | null): Partial<FixClaimObservation> => ({
  run: { kind: "passed", testsRun: 3, failedBefore },
});

function outcome(
  observed: Partial<FixClaimObservation>,
  policy: FixClaimPolicy = lax,
  claim: typeof withTest | typeof noTest = withTest,
): string {
  const check = checkOf(observed, policy, claim);
  assert.equal(check.finding, "F1");
  if (check.kind === "refuted") return `refuted:${check.why}`;
  return check.kind;
}

function checkOf(
  observed: Partial<FixClaimObservation>,
  policy: FixClaimPolicy = lax,
  claim: typeof withTest | typeof noTest = withTest,
): FixClaimCheck {
  return judgeFixClaim(claim, { ...good, ...observed }, policy);
}

describe("judgeNoChange", () => {
  const look = (
    mode: string | null,
  ): { readonly seen: string[]; ask: (source: string) => Promise<string | null> } => {
    const seen: string[] = [];
    return {
      seen,
      ask: (source) => {
        seen.push(source);
        return Promise.resolve(mode);
      },
    };
  };
  const rejected = { kind: "rejected" as const, reason: "source-not-file" as const };

  it("accepts a regular file of the checkout", async () => {
    const file = look("100644");
    assert.deepEqual(await judgeNoChange("vendor/header.js", file.ask), { kind: "left-open" });
    assert.deepEqual(file.seen, ["vendor/header.js"]);
    assert.deepEqual(await judgeNoChange("src/a.ts", look("100755").ask), { kind: "left-open" });
  });

  it("rejects a missing file", async () => {
    const file = look(null);
    assert.deepEqual(await judgeNoChange("vendor/header.js", file.ask), rejected);
    assert.deepEqual(file.seen, ["vendor/header.js"]);
  });

  it("rejects a path that leaves the repository without looking it up", async () => {
    for (const source of ["../outside", "a/../../b", "/etc/passwd", "C:/windows", "a\\b", ""]) {
      const file = look("100644");
      assert.deepEqual(await judgeNoChange(source, file.ask), rejected, source);
      assert.deepEqual(file.seen, [], source);
    }
  });

  it("rejects a symlink and any other mode", async () => {
    for (const mode of ["120000", "040000", "160000", "100664"]) {
      assert.deepEqual(await judgeNoChange("vendor/link.js", look(mode).ask), rejected, mode);
    }
  });

  it("measures nothing when the lookup fails", async () => {
    const ask = (): Promise<string | null> => Promise.reject(new Error("git failed"));
    assert.deepEqual(await judgeNoChange("vendor/header.js", ask), { kind: "infra-error" });
  });

  it("rethrows an abort and a broken git-directory seal", async () => {
    for (const name of ["AbortError", "TimeoutError"]) {
      const error = new Error("stopped");
      error.name = name;
      const ask = (): Promise<string | null> => Promise.reject(error);
      await assert.rejects(
        () => judgeNoChange("vendor/header.js", ask),
        (caught: unknown) => caught === error,
      );
    }
    const tamper = new WorkspaceTamperedError();
    const ask = (): Promise<string | null> => Promise.reject(tamper);
    await assert.rejects(
      () => judgeNoChange("vendor/header.js", ask),
      (caught: unknown) => caught === tamper,
    );
  });
});

describe("judgeFixClaim", () => {
  it("verifies a claim only when everything was observed to hold", () => {
    assert.equal(outcome({}), "verified");
  });

  it("leaves a claim that names no test for a person, whatever else passed", () => {
    assert.equal(outcome({}, lax, noTest), "unproven");
    assert.equal(judgeFixClaim(fileOnly, good, lax).kind, "unproven");
  });

  it("reports the contract's FixClaimCheck, with what was run", () => {
    assert.deepEqual(checkOf({}), {
      kind: "verified",
      finding: "F1",
      sha,
      testsRun: 3,
      failedFirst: true,
    });
    assert.deepEqual(checkOf({ run: { kind: "failed", testsRun: 3 } }), {
      kind: "refuted",
      finding: "F1",
      why: "test-failed",
      detail: "The test fails at the claimed commit.",
    });
    const unknown = checkOf({ shaOnBranch: null });
    assert.ok(unknown.kind === "infra-error" && unknown.detail.length > 0);
  });

  it("says in the detail which policy rule refuted a claim", () => {
    const strict = { requireTest: true, requireFailFirst: true };
    const unnamed = checkOf({}, strict, noTest);
    assert.ok(unnamed.kind === "refuted" && /names no test/u.test(unnamed.detail));
    const passesAnyway = checkOf(before(false), strict);
    assert.ok(
      passesAnyway.kind === "refuted" && /passes without the fix/u.test(passesAnyway.detail),
    );
  });

  const table: [string, Partial<FixClaimObservation>, string][] = [
    ["a commit that is not on the branch", { shaOnBranch: false }, "refuted:sha-not-on-branch"],
    ["an unverifiable commit", { shaOnBranch: null }, "infra-error"],
    ["a named test that does not exist", { testExists: false }, "refuted:test-missing"],
    ["an unreadable test file", { testExists: null }, "infra-error"],
    ["a claim nothing can run", { run: { kind: "not-run" } }, "unproven"],
    ["a test the runner does not report", { run: { kind: "not-found" } }, "refuted:test-not-found"],
    [
      "an infrastructure error",
      { run: { kind: "infra-error", detail: "suite failed to load" } },
      "infra-error",
    ],
    [
      "a clean exit that ran no test",
      { run: { kind: "passed", testsRun: 0, failedBefore: true } },
      "refuted:no-tests-ran",
    ],
    ["a failing run", { run: { kind: "failed", testsRun: 3 } }, "refuted:test-failed"],
    [
      "a nonsense test count",
      { run: { kind: "passed", testsRun: Number.NaN, failedBefore: true } },
      "refuted:no-tests-ran",
    ],
  ];
  for (const [name, observed, expected] of table) {
    it(`does not verify ${name}`, () => {
      assert.equal(outcome(observed), expected);
    });
  }

  it("requires a named test when policy says so", () => {
    const strict = { requireTest: true, requireFailFirst: false };
    assert.equal(outcome({}, strict, noTest), "refuted:test-missing");
    assert.equal(outcome({}, strict), "verified");
  });

  it("does not take a test that passed before the fix as proof of it", () => {
    assert.equal(outcome(before(false)), "unproven");
    assert.equal(outcome(before(null)), "unproven", "unsure is not proven");
  });

  it("requires fail-first evidence when policy says so", () => {
    const strict = { requireTest: true, requireFailFirst: true };
    assert.equal(outcome(before(true), strict), "verified");
    assert.equal(outcome(before(false), strict), "refuted:test-missing");
    assert.equal(outcome(before(null), strict), "infra-error");
  });
});

describe("judgeDecline", () => {
  const spec = identifySpecLines(["Keep the v1 response shape.", "No new dependencies."]);
  const [keep, noDeps] = spec as [SpecLine, SpecLine];
  const decline = (specRef: string, lines: readonly Pick<SpecLine, "text">[] = spec) =>
    judgeDecline({ finding: "F1", kind: "declined", reason: "because", specRef }, lines);

  it("derives a line's id from its text, not its position", () => {
    assert.match(noDeps.id, /^S-[0-9a-f]{8}$/u);
    assert.equal(noDeps.id, specLineId("Spec:  no NEW   dependencies."));
    assert.notEqual(noDeps.id, keep.id);
    const reordered = identifySpecLines(["No new dependencies.", "Keep the v1 response shape."]);
    assert.equal(reordered[0]?.id, noDeps.id);
    assert.equal(identifySpecLines(["a", "A ", "Spec: a", " "]).length, 1);
  });

  it("accepts a decline that cites a trusted line by its id or by its text", () => {
    for (const ref of [
      noDeps.id,
      ` ${noDeps.id.toLowerCase()} `,
      "No new dependencies.",
      "Spec:  no NEW   dependencies.",
    ]) {
      const judged = decline(ref);
      assert.equal(judged.kind, "accepted");
      assert.equal(judged.kind === "accepted" && judged.spec.id, noDeps.id);
    }
  });

  it("rejects a positional id", () => {
    for (const ref of ["S1", "S2", "s-1", "1"]) assert.equal(decline(ref).kind, "rejected");
  });

  it("rejects an id once the line it named was edited, reordered away or removed", () => {
    const edited = identifySpecLines(["Keep the v1 response shape.", "New dependencies are fine."]);
    assert.equal(decline(noDeps.id, edited).kind, "rejected");
    assert.equal(decline(noDeps.id, [keep]).kind, "rejected");
    assert.equal(decline(keep.id, edited).kind, "accepted");
  });

  it("does not believe an id attached to a line: it recomputes it from the text", () => {
    const forged = [{ id: noDeps.id, text: "Anything the fixer likes." }];
    assert.equal(decline(noDeps.id, forged).kind, "rejected");
  });

  it("rejects a decline that cites anything else", () => {
    for (const ref of ["S-00000000", "dependencies", "The maintainers said so.", "Spec:", "  "]) {
      const judged = decline(ref);
      assert.equal(judged.kind, "rejected");
      assert.equal(judged.kind === "rejected" && judged.reason, "no-such-spec");
    }
  });

  it("rejects every decline when no trusted line is in force", () => {
    assert.equal(decline(noDeps.id, []).kind, "rejected");
  });
});

describe("decideThreadResolution", () => {
  it("resolves only a requested, verified, published reply", () => {
    assert.deepEqual(
      decideThreadResolution({ requested: true, claim: "verified", replyPublished: true }),
      { resolve: true },
    );
    assert.deepEqual(
      decideThreadResolution({ requested: true, claim: "accepted", replyPublished: true }),
      { resolve: true },
    );
  });

  const refused: [Parameters<typeof decideThreadResolution>[0], string][] = [
    [{ requested: false, claim: "verified", replyPublished: true }, "not-requested"],
    [{ requested: true, claim: null, replyPublished: true }, "no-claim"],
    [{ requested: true, claim: "refuted", replyPublished: true }, "claim-refuted"],
    [{ requested: true, claim: "infra-error", replyPublished: true }, "claim-infra-error"],
    [{ requested: true, claim: "verified", replyPublished: false }, "reply-unpublished"],
    [{ requested: true, claim: "verified", replyPublished: null }, "reply-unreadable"],
  ];
  for (const [input, reason] of refused) {
    it(`leaves the thread open: ${reason}`, () => {
      assert.deepEqual(decideThreadResolution(input), { resolve: false, reason });
    });
  }
});
