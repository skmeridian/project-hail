import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { parseConfig } from "../../src/config/parse.js";
import {
  RULE_KEYS,
  RULE_MODES as CONFIG_MODES,
  RULE_SETTINGS,
} from "../../src/config/schema/rules.js";
import type { RulesConfig as ConfiguredRules } from "../../src/config/types.js";
import {
  RULE_IDS,
  RULE_MODES,
  RULE_PARAMS,
  toRulePredicates,
} from "../../src/policy/rules/index.js";
import type { RulesConfig } from "../../src/policy/rules/index.js";
import { unreadable } from "../../src/pipeline/types.js";
import { assertIssue, issuesOf, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const withRules = (rules: Raw, repoRules?: Raw): Raw => {
  const base = minimal();
  const repos = base["repos"] as Raw;
  return {
    ...base,
    defaults: { ...(base["defaults"] as Raw), rules },
    ...(repoRules === undefined
      ? {}
      : {
          repos: {
            "octo-org/widgets": { ...(repos["octo-org/widgets"] as Raw), rules: repoRules },
          },
        }),
  };
};

const FACTS = {
  head: "a".repeat(40),
  files: unreadable(),
  commits: unreadable(),
  waivers: unreadable(),
  bots: { ids: [], logins: [] },
};

describe("rules", () => {
  it("has every rule off unless named", () => {
    assert.deepEqual(widgets(minimal()).rules, {});
  });

  it("accepts a mode, or a mode with the rule's parameters, for every rule in the catalogue", () => {
    const needsParams: Readonly<Record<string, Raw>> = {
      "required-labels": { labels: ["ready"] },
      "branch-naming": { patterns: ["feature/*"] },
      "forbidden-paths": { paths: ["infra/**"] },
      "visual-approval": { paths: ["images/**"] },
    };
    const all = Object.fromEntries(
      RULE_IDS.map((id) => [id, { mode: "required", ...needsParams[id] }]),
    );
    const { rules } = widgets(withRules(all));
    assert.deepEqual(Object.keys(rules).sort(), [...RULE_IDS].sort());
    const short = widgets(withRules({ "conventional-title": "advisory", "linked-issue": "off" }));
    assert.deepEqual(short.rules, { "conventional-title": "advisory", "linked-issue": "off" });
  });

  it("hands the gate what it was given: the loaded section builds the predicates", () => {
    const loaded: ConfiguredRules = widgets(
      withRules({
        "conventional-title": "required",
        "description-not-empty": "advisory",
        "forbidden-paths": { mode: "required", paths: ["infra/**"] },
        "commit-signoff": "off",
      }),
    ).rules;
    const forGate: RulesConfig = loaded;
    const { required, advisory } = toRulePredicates(forGate, FACTS);
    assert.deepEqual(
      required.map((predicate) => predicate.id),
      ["rule-conventional-title", "rule-forbidden-paths"],
    );
    assert.deepEqual(
      advisory.map((predicate) => predicate.rule),
      ["description-not-empty"],
    );
  });

  it("refuses an unknown rule, mode or parameter with its path", () => {
    assertIssue(
      withRules({ "no-such-rule": "required" }),
      "defaults.rules.no-such-rule",
      /unknown key/u,
    );
    assertIssue(
      withRules({ "conventional-title": "strict" }),
      "defaults.rules.conventional-title",
      /./u,
    );
    assertIssue(
      withRules({ "conventional-title": { mode: "required", surprise: 1 } }),
      "defaults.rules.conventional-title.surprise",
      /unknown key/u,
    );
    assertIssue(
      withRules({ "human-approvals": { mode: "required", count: 0 } }),
      "defaults.rules.human-approvals.count",
      /./u,
    );
    assertIssue(
      withRules({ "no-new-skip-markers": { mode: "required", patterns: ["(a+)+$"] } }),
      "defaults.rules.no-new-skip-markers.patterns[0]",
      /nested quantifiers/u,
    );
    assertIssue(
      withRules({}, { "no-such-rule": "off" }),
      'repos["octo-org/widgets"].rules.no-such-rule',
      /unknown key/u,
    );
  });

  it("refuses to switch on a rule without its required parameters", () => {
    for (const id of ["required-labels", "branch-naming", "forbidden-paths", "visual-approval"]) {
      assertIssue(withRules({ [id]: "required" }), `defaults.rules.${id}`, /required parameters/u);
      const paths = issuesOf(withRules({ [id]: { mode: "advisory" } })).map((issue) => issue.path);
      assert.ok(
        paths.some((at) => at.startsWith(`defaults.rules.${id}.`)),
        paths.join(", "),
      );
      assert.doesNotThrow(() => parseConfig(withRules({ [id]: "off" })));
    }
  });

  it("layers a repository's rules over the defaults", () => {
    const { rules } = widgets(
      withRules(
        { "conventional-title": "required", "human-approvals": { mode: "required", count: 2 } },
        { "conventional-title": "off", "human-approvals": { mode: "advisory" } },
      ),
    );
    assert.deepEqual(rules, {
      "conventional-title": "off",
      "human-approvals": { mode: "advisory", count: 2 },
    });
  });

  it("mirrors the catalogue: the same rules, parameters, defaults and refinements", () => {
    assert.deepEqual([...RULE_KEYS], [...RULE_IDS]);
    assert.deepEqual([...CONFIG_MODES], [...RULE_MODES]);
    const describe = (schema: z.ZodType): unknown => z.toJSONSchema(schema, { io: "input" });
    // Values that only a refinement tells apart, which JSON Schema cannot show.
    const probes: unknown[] = [
      {},
      { labels: [" ready"] },
      { labels: ["ready"] },
      { patterns: ["feature/*"] },
      { paths: ["infra/**"] },
      ...["(a+)+$", "(\\w*)*x", "(a)\\1", "[", "x".repeat(201), "\\bxit\\(", "a{2}"].map(
        (pattern) => ({ patterns: [pattern] }),
      ),
    ];
    for (const id of RULE_IDS) {
      assert.deepEqual(describe(RULE_SETTINGS[id]), describe(RULE_PARAMS[id]), id);
      for (const probe of probes) {
        const here = RULE_SETTINGS[id].safeParse(probe);
        const there = RULE_PARAMS[id].safeParse(probe);
        assert.equal(here.success, there.success, `${id}: ${JSON.stringify(probe)}`);
        if (here.success) assert.deepEqual(here.data, there.data, id);
      }
    }
  });
});
