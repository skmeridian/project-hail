import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXTERNAL_AGENT_ROLE,
  externalAgentsOf,
  toAgentReviewerSpec,
  toExternalAgents,
} from "../../src/cli/compose/externalAgents.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { buildReviewer } from "../../src/reviewers/parse.js";
import { assertIssue, minimal, type Raw } from "./fixtures.js";

const cli = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
const agents = { alpha: { ...cli, timeout: "20m" }, beta: cli, gamma: cli };

/** `alpha` reviews, `beta` fixes, and `second` is the external reviewer. */
function raw(second: Raw, defaults: Raw = {}): Raw {
  const base = minimal();
  return {
    ...base,
    agents,
    reviewers: { second: { type: "agent", ...second } },
    defaults: {
      ...(base["defaults"] as Raw),
      roles: { review: { agents: ["alpha"] }, fix: { agents: ["beta"] } },
      external_review: { reviewers: ["second"] },
      ...defaults,
    },
  };
}

function parsed(second: Raw, defaults: Raw = {}) {
  const config = parseConfig(raw(second, defaults));
  const repo = config.repos["octo-org/widgets"];
  const reviewer = config.reviewers["second"];
  assert.ok(repo);
  assert.ok(reviewer?.type === "agent");
  return { config, repo, reviewer };
}

describe("a reviewer of type agent", () => {
  it("must differ from the fixer and should differ from the internal reviewer by default", () => {
    const { reviewer } = parsed({ agents: ["gamma"] });
    assert.equal(reviewer.distinct_from_fixer, "require");
    assert.equal(reviewer.distinct_from_reviewer, "prefer");
  });

  it("does not keep a worker from starting", () => {
    for (const external of ["required", "advisory", "off"]) {
      const { startProblems } = checkConfig(raw({ agents: ["gamma"] }, { review: { external } }));
      assert.deepEqual(
        startProblems.filter(({ path }) => path.startsWith("reviewers.")),
        [],
        external,
      );
    }
  });

  it("is run by nobody while the stage is off", () => {
    const rolesFor = (external: string) => {
      const { config, repo } = parsed({ agents: ["gamma"] }, { review: { external } });
      return externalAgentsOf(config, repo, "").map(({ assignment }) => assignment.runners);
    };
    assert.deepEqual(rolesFor("required"), [["gamma"]]);
    assert.deepEqual(rolesFor("off"), []);
  });

  it("names only configured agents, and pins one of its own", () => {
    assertIssue(raw({ agents: ["delta"] }), "reviewers.second.agents[0]", /not configured/);
    assertIssue(
      raw({ agents: ["gamma"], failover: ["delta"] }),
      "reviewers.second.failover[0]",
      /not configured/,
    );
    assertIssue(raw({ agents: ["gamma"], pinned: "alpha" }), "reviewers.second.pinned", /one of/);
  });

  it("refuses keys that only make sense for an account on the code host", () => {
    for (const extra of [
      { summon_comment: "review this" },
      { summon_identity: "operator" },
      { allow_time_bound_approval: true },
    ]) {
      assert.equal(checkConfig(raw({ agents: ["gamma"], ...extra })).ok, false);
    }
  });

  it("is run read-only with its own agents, rotation, model and rules", () => {
    const { config, repo } = parsed({
      agents: ["alpha", "gamma"],
      failover: ["beta"],
      rotate_every_rounds: 1,
      model: "example-large",
      distinct_from_reviewer: "require",
    });
    const second = toExternalAgents(config, repo, "PROMPT").get("second");
    assert.ok(second);
    assert.equal(second.notFixer, "require");
    assert.equal(second.notReviewer, "require");
    assert.equal(second.role.template, "PROMPT");
    assert.equal(second.role.assignment.role, EXTERNAL_AGENT_ROLE);
    assert.equal(second.role.assignment.profile, "read-only");
    assert.deepEqual(second.role.assignment.runners, ["alpha", "gamma"]);
    assert.deepEqual(second.role.assignment.failover, ["beta"]);
    assert.equal(second.role.assignment.rotateEveryRounds, 1);
    assert.equal(second.role.assignment.model, "example-large");
  });

  it("never gives the author a pass that counts: prefer and off hold only while advisory", () => {
    const rulesOf = (rule: string, external: string) => {
      const one = parsed(
        { agents: ["gamma"], distinct_from_fixer: rule },
        { review: { external } },
      );
      return [
        toExternalAgents(one.config, one.repo, "").get("second")?.notFixer,
        toAgentReviewerSpec("second", one.reviewer, one.repo).independence,
      ];
    };
    for (const rule of ["require", "prefer", "off"]) {
      assert.deepEqual(rulesOf(rule, "required"), ["require", "different-runner"], rule);
    }
    assert.deepEqual(rulesOf("require", "advisory"), ["require", "different-runner"]);
    assert.deepEqual(rulesOf("prefer", "advisory"), ["prefer", "allow"]);
    assert.deepEqual(rulesOf("off", "advisory"), ["off", "allow"]);
  });

  it("carries its limits into the definition", () => {
    const specOf = (second: Raw) => {
      const one = parsed({ agents: ["gamma"], ...second });
      return toAgentReviewerSpec("second", one.reviewer, one.repo);
    };
    assert.equal(specOf({}).policy.silenceMinutes, 0);
    const spec = specOf({ silence: "2h", max_summons_per_head: 1 });
    assert.equal(spec.policy.silenceMinutes, 120);
    assert.equal(spec.policy.maxSummonsPerHead, 1);
    const launcher = { launch: () => Promise.resolve() };
    assert.equal(buildReviewer(spec, { agentLauncher: launcher }).id, "second");
  });
});

describe("hail config check, for a reviewer of type agent", () => {
  const warned = (second: Raw, defaults: Raw = {}): boolean => {
    const check = checkConfig(raw(second, defaults));
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    return check.warnings.some((warning) => warning.message.includes("left with no agent"));
  };

  it("warns when the rules can bar every agent it has", () => {
    assert.equal(warned({ agents: ["gamma"] }), false);
    assert.equal(warned({ agents: ["beta"] }), true, "beta fixes");
    assert.equal(warned({ agents: ["beta"], failover: ["gamma"] }), false);
    assert.equal(warned({ agents: ["beta", "gamma"], pinned: "beta" }), true);
    const prefer = { agents: ["beta"], distinct_from_fixer: "prefer" };
    assert.equal(warned(prefer), true, "a required review never comes from the author");
    assert.equal(warned(prefer, { review: { external: "advisory" } }), false);
    assert.equal(warned({ agents: ["alpha"] }), false, "preferred only");
    assert.equal(warned({ agents: ["alpha"], distinct_from_reviewer: "require" }), true);
    assert.equal(
      warned({ agents: ["alpha", "beta"], distinct_from_reviewer: "require" }),
      true,
      "each rule bars one of the two",
    );
    assert.equal(
      warned(
        { agents: ["gamma"] },
        {
          roles: {
            review: { agents: ["alpha"] },
            fix: { agents: ["beta"], when: [{ labels: ["bug"], agents: ["gamma"] }] },
          },
        },
      ),
      true,
      "gamma fixes only under a rule",
    );
  });

  it("warns that prefer and off have no effect while the external review is required", () => {
    const said = (rule: string, external: string): boolean =>
      checkConfig(
        raw({ agents: ["gamma"], distinct_from_fixer: rule }, { review: { external } }),
      ).warnings.some((warning) => warning.path === "reviewers.second.distinct_from_fixer");
    assert.equal(said("prefer", "required"), true);
    assert.equal(said("off", "required"), true);
    assert.equal(said("require", "required"), false);
    assert.equal(said("prefer", "advisory"), false);
  });

  it("says nothing when the rule cannot apply", () => {
    assert.equal(warned({ agents: ["beta"] }, { fix: { enabled: false } }), false);
    assert.equal(warned({ agents: ["beta"] }, { review: { external: "off" } }), false);
  });
});
