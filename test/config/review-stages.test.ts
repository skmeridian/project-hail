import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toMergeConfig } from "../../src/cli/compose/loop.js";
import { toGateReviewConfig, toReviewStages } from "../../src/cli/compose/review.js";
import { checkConfig, formatConfigCheck } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import {
  anyReviewRequired,
  reviewStagesOf,
  unreviewedMergeRefused,
} from "../../src/config/reviewStages.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";
import { REVIEW_STAGE_CASES, STAGE_COMBINATIONS } from "./reviewStageCases.js";

const REVIEWER = { type: "status-check", check: "second-opinion", source: "app:4242" };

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

  describe("a merge Hail writes needs a required stage or merge.allow_unreviewed", () => {
    assert.equal(REVIEW_STAGE_CASES.length, 90);
    for (const c of REVIEW_STAGE_CASES) {
      it(`${c.refused ? "does not load" : "loads"}: ${c.name}`, () => {
        const raw = withDefaults(
          {
            ...chain,
            review: { internal: c.internal, external: c.external },
            merge: { mode: c.mode, allow_unreviewed: c.allowUnreviewed },
          },
          true,
        );
        if (c.refused) {
          assertIssue(
            raw,
            "defaults.merge.allow_unreviewed",
            /must be true to merge while neither/u,
          );
        } else {
          assert.deepEqual(stages(raw), { internal: c.internal, external: c.external });
        }
        assert.equal(
          unreviewedMergeRefused(
            { internal: c.internal, external: c.external },
            { allowUnreviewed: c.allowUnreviewed, mergeWrites: c.mergeWrites },
          ),
          c.refused,
        );
      });
    }

    it("applies to the older spelling, to an override and to an advisory review with no reviewers", () => {
      const message = /must be true to merge while neither/u;
      assertIssue(
        withDefaults({ review: { enabled: false } }),
        "defaults.merge.allow_unreviewed",
        message,
      );
      const override = minimal({ repos: { "octo-org/widgets": { review: { internal: "off" } } } });
      assertIssue(override, "defaults.merge.allow_unreviewed", message);
      assertIssue(
        withDefaults({ review: { internal: "advisory" } }),
        "defaults.merge.allow_unreviewed",
        message,
      );
    });

    it("fails closed: only an explicit true allows, only an explicit false says nothing is written", () => {
      const none = { internal: "advisory", external: "off" } as const;
      assert.equal(unreviewedMergeRefused(none, {}), true);
      assert.equal(unreviewedMergeRefused(none, { mergeWrites: false }), false);
      assert.equal(unreviewedMergeRefused(none, { allowUnreviewed: true }), false);
      assert.equal(anyReviewRequired(none), false);
      assert.equal(anyReviewRequired({ internal: "off", external: "required" }), true);
    });
  });

  it("rejects an unknown stage value", () => {
    assertIssue(
      withDefaults({ review: { internal: "optional" } }),
      "defaults.review.internal",
      /./u,
    );
  });

  describe("config check", () => {
    const report = (sections: Raw) => {
      const check = checkConfig(withDefaults(sections, true));
      assert.equal(check.ok, true, JSON.stringify(check.problems));
      // The fixture has one agent for both roles, which has a warning of its own.
      const own = check.warnings.filter((one) => !one.path.endsWith("distinct_from_fixer"));
      // So has its fixer without `checks.commands` and `checks.claim_tests`.
      const notes = check.notes.filter((one) => !/\.checks\.\w+$/u.test(one.path));
      return { warnings: own, notes };
    };
    const REVIEW = 'repos["octo-org/widgets"].review';

    it("says nothing about the default: internal required, external off for want of a reviewer", () => {
      assert.deepEqual(report({}), { warnings: [], notes: [] });
      assert.deepEqual(report(chain), { warnings: [], notes: [] });
    });

    for (const [internal, external, reviewed] of STAGE_COMBINATIONS) {
      it(`${reviewed ? "does not warn" : "warns once, loudly"}: internal ${internal}, external ${external}`, () => {
        const { warnings } = report({
          ...chain,
          review: { internal, external },
          merge: { allow_unreviewed: true },
        });
        assert.equal(warnings.length, reviewed ? 0 : 1);
        if (!reviewed) {
          assert.equal(warnings[0]?.path, REVIEW);
          assert.match(warnings[0]?.message ?? "", /^NO REVIEW IS REQUIRED: /u);
          assert.match(
            warnings[0]?.message ?? "",
            new RegExp(`internal is ${internal} and external is ${external}`, "u"),
          );
        }
      });
    }

    it("warns when Hail merges unreviewed, and only notes it when a person merges", () => {
      const auto = report({ review: { internal: "advisory" }, merge: { allow_unreviewed: true } });
      assert.equal(auto.warnings.length, 1);
      assert.match(auto.warnings[0]?.message ?? "", /Hail merges such a pull request itself/u);
      assert.deepEqual(auto.notes, []);
      for (const mode of ["manual", "dry-run"]) {
        const person = report({ review: { enabled: false }, merge: { mode } });
        assert.deepEqual(person.warnings, [], mode);
        assert.equal(person.notes.length, 1, mode);
        const message = person.notes[0]?.message ?? "";
        assert.match(message, /^NO REVIEW IS REQUIRED: /u);
        assert.ok(message.includes(`a person merges (merge.mode ${mode}), and that person is`));
      }
    });

    it("notes, without warning, a stage set to advisory or off while another is required", () => {
      assert.deepEqual(report({ ...chain, review: { internal: "advisory" } }), {
        warnings: [],
        notes: [
          {
            path: `${REVIEW}.internal`,
            message:
              "is advisory: the review runs and its verdict is posted, but it does not block a merge",
          },
        ],
      });
      assert.deepEqual(report({ review: { external: "off" } }), {
        warnings: [],
        notes: [{ path: `${REVIEW}.external`, message: "is off: this review never runs" }],
      });
    });

    it("prints notes after warnings, and a switched-off repository has only the one about that", () => {
      const text = formatConfigCheck(checkConfig(withDefaults({ review: { external: "off" } })));
      assert.match(
        text,
        /\nnotes \(3\):\n {2}- repos\["octo-org\/widgets"\]\.review\.external: is off/u,
      );
      const off = minimal({
        repos: {
          "octo-org/widgets": {
            mode: "off",
            review: { enabled: false },
            merge: { mode: "manual" },
          },
        },
      });
      const check = checkConfig(off);
      assert.deepEqual(check.warnings, []);
      const [note, ...others] = check.notes;
      assert.deepEqual([note?.path, others], ['repos["octo-org/widgets"].mode', []]);
      assert.match(note?.message ?? "", /mode: shadow first.* then set off/u);
    });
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
  it("the merge mapper and the gate mapper take stage requirements from reviewStagesOf only", () => {
    const now = new Date("2026-03-01T00:00:00Z");
    const mapped = (review: Raw) => {
      const config = parseConfig(
        withDefaults({ ...chain, review, merge: { allow_unreviewed: true } }, true),
      );
      const repo = config.repos["octo-org/widgets"];
      assert.ok(repo);
      return {
        merge: toMergeConfig(config, repo, now),
        gate: toGateReviewConfig(config, "octo-org/widgets"),
      };
    };
    // A reviewer chain is configured in every case; only the stage setting differs.
    assert.equal(mapped({}).merge.externalReviewRequired, true);
    assert.equal(mapped({ external: "advisory" }).merge.externalReviewRequired, false);
    assert.equal(mapped({ external: "off" }).merge.externalReviewRequired, false);
    assert.equal(mapped({}).merge.allowUnreviewed, true);
    assert.deepEqual(mapped({ internal: "advisory", external: "advisory" }).gate, {
      internalReview: "advisory",
      externalReview: "advisory",
      allowUnreviewed: true,
      fixOnRedChecks: true,
    });
    const without = parseConfig(withDefaults({ fix: { enabled: false } }, false));
    assert.equal(toGateReviewConfig(without, "octo-org/widgets")?.fixOnRedChecks, false);
    assert.equal(toGateReviewConfig(parseConfig(minimal()), "octo-org/unlisted"), undefined);
  });
});
