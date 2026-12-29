import assert from "node:assert/strict";
import { test } from "node:test";

import { warnSameTool } from "../../src/cli/compose/startChecks.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import type { JobNeed } from "../../src/core/types.js";
import { minimal } from "./fixtures.js";

type Values = Record<string, unknown>;

/** A configuration in which alpha reviews, beta fixes and gamma gives the second opinion. */
function raw(agents: Values, more: Values = {}, reviewer: Values = {}): Values {
  const base = minimal();
  const roles = { review: { agents: ["alpha"] }, fix: { agents: ["beta"] } };
  const cli = (adapter: string): Values => ({
    ...{ type: "cli", adapter, auth: { mode: "subscription" } },
  });
  return {
    ...base,
    agents: { alpha: cli("claude"), beta: cli("codex"), gamma: cli("gemini"), ...agents },
    reviewers: { second: { type: "agent", agents: ["gamma"], ...reviewer } },
    defaults: {
      ...(base["defaults"] as Values),
      ...{ roles, external_review: { reviewers: ["second"] }, ...more },
    },
    repos: { "octo-org/widgets": {} },
  };
}

/** The findings about one tool under two names, as `<setting>: <message>`. */
function said(source: Values): string[] {
  const found = checkConfig(source);
  assert.equal(found.ok, true, JSON.stringify(found.problems));
  return found.warnings
    .filter(({ message }) => message.includes("same tool"))
    .map(({ path, message }) => `${path.replace('repos["octo-org/widgets"].', "")}: ${message}`);
}

const claude = (model?: string): Values => ({
  ...{ type: "cli", adapter: "claude", auth: { mode: "subscription" } },
  ...(model === undefined ? {} : { model }),
});

test("different tools are no finding", () => {
  assert.deepEqual(said(raw({})), []);
});

test("a reviewer and a fixer with one adapter are named, once for each rule", () => {
  const found = said(raw({ beta: claude() }));
  assert.equal(found.length, 2, found.join("\n"));
  assert.match(found[0] ?? "", /^review\.distinct_from_fixer: is require, but alpha and beta are/u);
  assert.match(found[1] ?? "", /^fix\.distinct_from_reviewer: is \w+, but alpha and beta are/u);
  assert.doesNotMatch(found.join("\n"), /claude/u, "names only");
});

test("an external agent is compared with the fixer and with the internal reviewer", () => {
  const fixer = said(raw({ gamma: { ...claude(), adapter: "codex" } }));
  assert.equal(fixer.length, 1, fixer.join("\n"));
  assert.match(fixer[0] ?? "", /second: distinct_from_fixer is require, but beta and gamma/u);
  const reviewer = said(raw({ gamma: claude() }));
  assert.equal(reviewer.length, 1, reviewer.join("\n"));
  assert.match(reviewer[0] ?? "", /second: distinct_from_reviewer is prefer, but alpha and gamma/u);
});

test("two models of one tool differ only when both are named", () => {
  assert.deepEqual(said(raw({ alpha: claude("small"), beta: claude("large") })), []);
  assert.equal(said(raw({ alpha: claude("small"), beta: claude("small") })).length, 2);
  assert.equal(said(raw({ alpha: claude("small"), beta: claude() })).length, 2);
  // The role's model is what its first choices run with. A stand-in keeps its own.
  const roles = (fix: Values): Values => ({ roles: { review: { agents: ["alpha"] }, fix } });
  const agents = { alpha: claude("small"), beta: claude("small") };
  assert.deepEqual(said(raw(agents, roles({ agents: ["beta"], model: "large" }))), []);
  const standIn = roles({ agents: ["gamma"], failover: ["beta"], model: "large" });
  assert.equal(said(raw(agents, standIn, { agents: ["alpha"] })).length > 0, true);
});

test("an agent named only by a when rule is compared, with its own model", () => {
  const roles = {
    roles: {
      review: { agents: ["alpha"] },
      fix: {
        agents: ["gamma"],
        model: "large",
        when: [{ labels: ["bug"], agents: ["beta"] }],
      },
    },
  };
  const found = said(raw({ alpha: claude(), beta: claude() }, roles));
  assert.match(found.join("\n"), /alpha and beta/u);
  const differ = said(
    raw(
      { alpha: claude("small"), beta: claude("large") },
      {
        roles: {
          review: { agents: ["alpha"], model: "small" },
          fix: {
            agents: ["gamma"],
            model: "small",
            when: [{ labels: ["bug"], agents: ["beta"] }],
          },
        },
      },
    ),
  );
  assert.deepEqual(differ, []);
});

test("a rule that is off and a stage that is off are not looked at", () => {
  const off = {
    review: { distinct_from_fixer: "off" },
    fix: { distinct_from_reviewer: "off" },
  };
  assert.deepEqual(said(raw({ beta: claude() }, off)), []);
  const external = { review: { external: "off" } };
  assert.deepEqual(said(raw({ gamma: claude() }, external)), []);
});

test("the start of a worker that runs agents says the same", () => {
  const source = raw({ beta: claude() });
  const lines: string[] = [];
  const warn = (text: string): void => void lines.push(text);
  const config = parseConfig(source);
  warnSameTool(config, { capabilities: new Set<JobNeed>(), warn });
  assert.equal(lines.length, 0);
  warnSameTool(config, { capabilities: new Set(["workspace", "agent"] as const), warn });
  assert.equal(lines.length, 1);
  for (const { path, message } of checkConfig(source).warnings) {
    if (message.includes("same tool")) assert.ok(lines[0]?.includes(`${path} ${message}`), path);
  }
});
