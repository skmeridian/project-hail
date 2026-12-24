import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_PERMISSION_MATRIX } from "../../src/authz/matrix.js";
import { decidePrTreatment } from "../../src/authz/outsidePr.js";
import type { OutsidePrFacts, PrTreatment } from "../../src/authz/outsidePr.js";
import { resolveRole } from "../../src/authz/roles.js";
import type { OutsidePrPolicy, Readable, RoleResolution } from "../../src/authz/types.js";

import { NO_FACTS, SOURCES, UNREADABLE, alice, bob, mallory, ok } from "./support.js";

const role = (actor: { login: string }): RoleResolution => resolveRole(actor, SOURCES, NO_FACTS);
const REVIEW: OutsidePrPolicy = "review-only-after-maintainer-opt-in";

function treat(
  fork: Readable<boolean>,
  author: { login: string },
  sponsor: Readable<RoleResolution | null>,
  policy: OutsidePrPolicy,
): PrTreatment {
  const facts: OutsidePrFacts = { headIsFork: fork, author: role(author), optedInBy: sponsor };
  return decidePrTreatment(facts, policy, DEFAULT_PERMISSION_MATRIX);
}

describe("decidePrTreatment", () => {
  it("gives a same-repository pull request by an author with a role the full loop", () => {
    for (const policy of ["ignore", REVIEW] as const) {
      assert.deepEqual(treat(ok(false), bob, ok(null), policy), {
        mode: "full",
        outside: false,
        allowWriteProfile: true,
        allowCheckCommands: true,
        allowSecrets: true,
        configFrom: "base",
        reason: "trusted",
      });
    }
  });

  it("decides every outside case, and never grants write, checks or secrets", () => {
    const maintainer = ok(role(alice));
    const cases: [
      Readable<boolean>,
      { login: string },
      Readable<RoleResolution | null>,
      OutsidePrPolicy,
      PrTreatment["mode"],
      PrTreatment["reason"],
    ][] = [
      [ok(true), mallory, maintainer, "ignore", "ignore", "outside-ignored"],
      [ok(false), mallory, maintainer, "ignore", "ignore", "outside-ignored"],
      [ok(true), alice, maintainer, "ignore", "ignore", "outside-ignored"],
      [ok(true), mallory, ok(null), REVIEW, "ignore", "outside-awaiting-maintainer"],
      [ok(true), mallory, UNREADABLE, REVIEW, "ignore", "outside-awaiting-maintainer"],
      [ok(true), mallory, ok(role(bob)), REVIEW, "ignore", "outside-awaiting-maintainer"],
      [ok(true), mallory, ok(role(mallory)), REVIEW, "ignore", "outside-awaiting-maintainer"],
      [ok(true), mallory, maintainer, REVIEW, "review-only", "outside-review-only"],
      [ok(false), mallory, maintainer, REVIEW, "review-only", "outside-review-only"],
      [ok(true), alice, maintainer, REVIEW, "review-only", "outside-review-only"],
      [UNREADABLE, alice, maintainer, REVIEW, "review-only", "outside-review-only"],
      [UNREADABLE, alice, maintainer, "ignore", "ignore", "outside-ignored"],
    ];
    for (const [fork, author, sponsor, policy, mode, reason] of cases) {
      const treatment = treat(fork, author, sponsor, policy);
      assert.deepEqual(
        treatment,
        {
          mode,
          outside: true,
          allowWriteProfile: false,
          allowCheckCommands: false,
          allowSecrets: false,
          configFrom: "base",
          reason,
        },
        `${JSON.stringify(fork)} ${author.login} ${policy}`,
      );
    }
  });

  it("treats an unknown policy value as ignore", () => {
    const treatment = treat(ok(true), mallory, ok(role(alice)), "auto" as OutsidePrPolicy);
    assert.equal(treatment.mode, "ignore");
  });
});
