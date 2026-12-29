import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toRoleAssignment } from "../../src/cli/compose/agentSettings.js";
import { staffingOf } from "../../src/cli/compose/staffing.js";
import { checkConfig as checkWith } from "../../src/config/check.js";
import type { ConfigIssue } from "../../src/config/errors.js";
import { parseConfig } from "../../src/config/parse.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";
import { assignmentForLabels } from "../../src/runners/choice.js";

const checkConfig = (source: unknown) => checkWith(source, staffingOf);

const cli = (adapter: string): Raw => ({
  type: "cli",
  adapter,
  auth: { mode: "subscription" },
});

const pathAgents = {
  alpha: cli("example-cli-a"),
  beta: cli("example-cli-b"),
  gamma: cli("example-cli-c"),
};

function configured(roles: Raw, agents: Raw): Raw {
  const base = minimal();
  return {
    ...base,
    agents,
    defaults: { ...(base["defaults"] as Raw), roles },
  };
}

describe("role choice in configuration", () => {
  it("accepts an object failover and a when rule, and refuses an unknown agent", () => {
    const roles = {
      review: {
        agents: ["alpha"],
        failover: [{ agent: "beta", model: "example-small", effort: "low" }],
        when: [{ labels: ["bug"], agents: ["gamma"], model: "example-tiny" }],
      },
      fix: { agents: ["gamma"] },
    };
    const agents = pathAgents;
    const review = widgets(configured(roles, agents)).roles.review;
    assert.deepEqual(review?.failover, [{ agent: "beta", model: "example-small", effort: "low" }]);
    assert.deepEqual(review?.when[0]?.labels, ["bug"]);
    const assignment = toRoleAssignment("review", "read-only", review ?? assert.fail());
    assert.deepEqual(assignment.failover, ["beta"]);
    assert.deepEqual(assignment.failoverSpecs, { beta: { model: "example-small", effort: "low" } });
    assert.equal(assignment.when?.[0]?.model, "example-tiny");
    assertIssue(
      configured(
        {
          review: { agents: ["helper"], failover: [{ agent: "nobody" }] },
          fix: { agents: ["helper"] },
        },
        { helper: cli("example-cli") },
      ),
      "defaults.roles.review.failover[0]",
      /not configured under agents/u,
    );
    assertIssue(
      configured(
        {
          review: { agents: ["helper"], when: [{ labels: ["bug"], agents: ["nobody"] }] },
          fix: { agents: ["helper"] },
        },
        { helper: cli("example-cli") },
      ),
      "defaults.roles.review.when[0].agents[0]",
      /not configured under agents/u,
    );
    assertIssue(
      configured(
        { review: { agents: ["helper"], profile: "workspace-write" }, fix: { agents: ["helper"] } },
        { helper: cli("example-cli") },
      ),
      "defaults.roles.review.profile",
      /unknown key/u,
    );
  });

  it("prints the choice, the rules and the backups, and says plan and build do not run", () => {
    const check = checkConfig(
      configured(
        {
          review: {
            agents: ["alpha"],
            model: "example-large",
            effort: "high",
            failover: [{ agent: "beta", model: "example-small", effort: "low" }],
            when: [{ labels: ["bug"], agents: ["gamma"], model: "example-tiny" }],
          },
          fix: { agents: ["gamma"] },
        },
        pathAgents,
      ),
    );
    assert.deepEqual(check.problems, []);
    assert.deepEqual(check.agents["octo-org/widgets"], [
      "review: alpha; model example-large; effort high; failover beta (model example-small, effort low); when bug: gamma, model example-tiny; not the agent that wrote the change: require",
      "fix: gamma; not the agent that raised the findings: prefer",
      "resolve: gamma; the agents of fix",
      "plan: alpha; model example-large; effort high; failover beta (model example-small, effort low); when bug: gamma, model example-tiny; the agents of review; nothing runs this role yet",
      "build: gamma; the agents of fix; nothing runs this role yet",
    ]);
  });

  it("warns when a known agent cannot do the role, and stays quiet about a path", () => {
    const direct = {
      type: "direct",
      api: "openai-compatible",
      base_url: "https://model.example",
      model: "example-local",
      mode: "single-shot",
    };
    const said = (roles: Raw, agents: Raw): string[] =>
      checkConfig(configured(roles, agents))
        .warnings.map((warning: ConfigIssue) => warning.message)
        .filter((message) => message.includes("cannot take") || message.includes("when rule"));
    assert.deepEqual(
      said({ review: { agents: ["alpha"] }, fix: { agents: ["alpha"] } }, { alpha: direct }),
      ["alpha cannot take fix: it does not offer the workspace-write profile"],
    );
    assert.deepEqual(
      said(
        { review: { agents: ["alpha"], effort: "high" }, fix: { agents: ["alpha"] } },
        { alpha: cli("gemini") },
      ),
      ["alpha cannot take review at effort high: this agent cannot be given an effort"],
    );
    assert.deepEqual(
      said(
        { review: { agents: ["alpha"] }, fix: { agents: ["alpha"], min_enforcement: "sandboxed" } },
        { alpha: cli("claude-code") },
      ),
      [
        "alpha cannot take fix: it enforces the workspace-write profile at prompt-only, below sandboxed",
      ],
    );
    assert.deepEqual(
      said(
        {
          review: { agents: ["alpha"], effort: "max", min_enforcement: "sandboxed" },
          fix: { agents: ["alpha"] },
        },
        { alpha: cli("example-cli") },
      ),
      [],
    );
    assert.deepEqual(
      said(
        {
          review: {
            agents: ["alpha"],
            pinned: "alpha",
            effort: "high",
            when: [{ labels: ["bug"], agents: ["beta"] }],
          },
          fix: { agents: ["alpha"] },
        },
        { alpha: cli("example-cli"), beta: cli("gemini") },
      ),
      ["beta cannot take review at effort high: this agent cannot be given an effort"],
    );
    assert.deepEqual(
      said(
        {
          review: { agents: ["alpha"], model: "example-large", failover: ["beta"] },
          fix: { agents: ["alpha"] },
        },
        { alpha: cli("claude-code"), beta: cli("claude-code") },
      ),
      ["beta cannot take review: this stand-in is given no model, and the agent names none"],
    );
    const plan = checkConfig(
      configured(
        { review: { agents: ["alpha"] }, fix: { agents: ["alpha"] }, plan: { agents: ["alpha"] } },
        { alpha: cli("example-cli") },
      ),
    );
    assert.ok(
      plan.warnings.some((warning: ConfigIssue) =>
        /roles\.plan .*no effect yet/u.test(`${warning.path} ${warning.message}`),
      ),
    );
  });

  it("loads a configuration that sets plan and build", () => {
    const repo = widgets(
      configured(
        {
          review: { agents: ["alpha"] },
          fix: { agents: ["alpha"] },
          plan: { agents: ["alpha"], model: "example-small" },
          build: { agents: ["alpha"] },
        },
        { alpha: cli("example-cli") },
      ),
    );
    assert.equal(repo.roles.plan?.model, "example-small");
    assert.deepEqual(repo.roles.build?.agents, ["alpha"]);
    assert.equal(parseConfig(minimal()).repos["octo-org/widgets"]?.roles.plan, undefined);
  });

  it("resolves a planner label rule with its own agent, model and effort", () => {
    const repo = widgets(
      configured(
        {
          review: { agents: ["alpha"] },
          fix: { agents: ["alpha"] },
          plan: {
            agents: ["alpha"],
            model: "example-base",
            effort: "low",
            when: [
              { labels: ["careful"], agents: ["beta"], model: "example-plan", effort: "high" },
            ],
          },
        },
        pathAgents,
      ),
    );
    const settings = repo.roles.plan ?? assert.fail("plan role should load");
    const assignment = assignmentForLabels(toRoleAssignment("plan", "read-only", settings), [
      "careful",
    ]);
    assert.deepEqual(
      [assignment.runners, assignment.model, assignment.effort],
      [["beta"], "example-plan", "high"],
    );
  });
});
