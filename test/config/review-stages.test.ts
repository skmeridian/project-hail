import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toReviewStages } from "../../src/cli/compose/review.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { reviewStagesOf } from "../../src/config/reviewStages.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const REVIEWER = { type: "status-check", check: "second-opinion" };

/** The minimal configuration with extra `defaults` sections, and optionally one configured reviewer. */
const withDefaults = (sections: Raw, reviewer = false): Raw => {
  const base = minimal(reviewer ? { reviewers: { second: REVIEWER } } : {});
  return { ...base, defaults: { ...(base["defaults"] as Raw), ...sections } };
};
const chain = { external_review: { reviewers: ["second"] } };
const stages = (raw: Raw) => reviewStagesOf(widgets(raw));

describe("review stages", () => {
  it("default: internal required; external required with a reviewer chain, else off", () => {
    assert.deepEqual(stages(minimal()), { internal: "required", external: "off" });
    assert.deepEqual(stages(withDefaults(chain, true)), {
      internal: "required",
      external: "required",
    });
  });

  it("accepts every combination of required, advisory and off", () => {
    for (const internal of ["required", "advisory", "off"] as const) {
      for (const external of ["required", "advisory", "off"] as const) {
        const raw = withDefaults(
          { ...chain, review: { internal, external }, merge: { allow_unreviewed: true } },
          true,
        );
        assert.deepEqual(stages(raw), { internal, external });
      }
    }
  });

  it("keeps review.enabled as an alias: true is required, false is off", () => {
    const off = withDefaults({ review: { enabled: false }, merge: { mode: "manual" } });
    assert.equal(stages(off).internal, "off");
    assert.equal(stages(withDefaults({ review: { enabled: true } })).internal, "required");
    assertIssue(
      withDefaults({ review: { enabled: false, internal: "advisory" } }),
      "defaults.review.enabled",
      /contradicts review\.internal/u,
    );
  });

  it("needs no review role while the internal review is off", () => {
    const raw = withDefaults({
      review: { internal: "off" },
      roles: { fix: { agents: ["helper"] } },
      merge: { mode: "manual" },
    });
    assert.equal(widgets(raw).roles.review, undefined);
    assertIssue(
      withDefaults({ review: { internal: "advisory" }, roles: { fix: { agents: ["helper"] } } }),
      "defaults.roles.review",
      /is required while review is enabled/u,
    );
  });

  it("refuses an external stage without a reviewer chain", () => {
    for (const external of ["required", "advisory"]) {
      assertIssue(
        withDefaults({ review: { external } }),
        "defaults.review.external",
        /needs at least one reviewer/u,
      );
    }
    assert.equal(stages(withDefaults({ review: { external: "off" } })).external, "off");
  });

  it("refuses to merge with both stages off unless merge.allow_unreviewed is true", () => {
    const bothOff = { review: { internal: "off", external: "off" } };
    for (const mode of ["direct", "auto-merge", "queue"]) {
      assertIssue(
        withDefaults({ ...bothOff, merge: { mode } }),
        "defaults.merge.allow_unreviewed",
        /must be true to merge while review\.internal and review\.external are both off/u,
      );
    }
    for (const mode of ["manual", "dry-run"]) {
      assert.ok(parseConfig(withDefaults({ ...bothOff, merge: { mode } })));
    }
    assert.ok(parseConfig(withDefaults({ ...bothOff, merge: { allow_unreviewed: true } })));
    assertIssue(
      withDefaults({ review: { enabled: false } }),
      "defaults.merge.allow_unreviewed",
      /must be true/u,
    );
    const override = minimal({
      repos: { "octo-org/widgets": { review: { internal: "off" } } },
    });
    assertIssue(override, "defaults.merge.allow_unreviewed", /must be true/u);
  });

  it("rejects an unknown stage value", () => {
    assertIssue(
      withDefaults({ review: { internal: "optional" } }),
      "defaults.review.internal",
      /./u,
    );
  });

  it("config check warns about every stage that is advisory or off", () => {
    const raw = withDefaults({ ...chain, review: { internal: "advisory", external: "off" } }, true);
    const check = checkConfig(raw);
    assert.equal(check.ok, true);
    assert.deepEqual(check.warnings, [
      {
        path: 'repos["octo-org/widgets"].review.internal',
        message:
          "is advisory: the review runs and its verdict is posted, but it does not block a merge",
      },
      {
        path: 'repos["octo-org/widgets"].review.external',
        message: "is off: this review never runs",
      },
    ]);
    assert.deepEqual(checkConfig(withDefaults(chain, true)).warnings, []);
  });

  it("config check does not warn when the external stage is off only because no reviewer is configured", () => {
    assert.deepEqual(checkConfig(withDefaults({}, true)).warnings, []);
    assert.deepEqual(checkConfig(withDefaults({ review: { external: "off" } }, true)).warnings, [
      {
        path: 'repos["octo-org/widgets"].review.external',
        message: "is off: this review never runs",
      },
    ]);
    assert.deepEqual(
      checkConfig(withDefaults({ review: { enabled: false }, merge: { mode: "manual" } }, true))
        .warnings,
      [
        {
          path: 'repos["octo-org/widgets"].review.internal',
          message: "is off: this review never runs",
        },
      ],
    );
  });

  it("toReviewStages hands the handlers the stages, and nothing for an unlisted repository", () => {
    const config = parseConfig(withDefaults({ ...chain, review: { external: "advisory" } }, true));
    assert.deepEqual(toReviewStages(config, "Octo-Org/Widgets"), {
      internal: "required",
      external: "advisory",
      allowUnreviewedMerge: false,
    });
    assert.equal(toReviewStages(config, "octo-org/unlisted"), undefined);
  });
});
