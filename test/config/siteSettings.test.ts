import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { SITE_SETTINGS } from "../../src/config/siteSettingList.js";
import { judgeChanges, overlay, sourcesOf } from "../../src/config/siteSettings.js";
import type { SiteChange } from "../../src/config/siteSettings.js";

const NOW = new Date("2031-01-02T12:00:00Z");
const SLUG = "octo-org/widgets";

const change = (path: string, value: unknown, more: Partial<SiteChange> = {}): SiteChange => ({
  ...{ repo: SLUG, path, value, by: "1001", at: NOW, until: null },
  ...more,
});

const agent = (model?: string) => ({
  ...{ type: "cli", adapter: "claude-code", auth: { mode: "subscription" } },
  ...(model === undefined ? {} : { model }),
});

function file(changes: object = {}, defaults: object = {}, repo: object = {}) {
  return {
    version: 1,
    forges: {
      main: {
        webhook: { enabled: false },
        polling: { enabled: true },
        kind: "github",
        bot_id: "4000",
        auth: { type: "token", token: "${env:HAIL_BOT}" },
      },
    },
    agents: { alpha: agent(), beta: agent(), gamma: agent() },
    website: { changes: { enabled: true, accounts: ["1001"], ...changes } },
    defaults: {
      trust: { maintainers: ["1001"] },
      ...defaults,
      roles: { review: { agents: ["alpha"] }, fix: { agents: ["beta"], model: "model-b" } },
    },
    repos: { [SLUG]: repo, "octo-org/gadgets": {} },
  };
}

const codes = (raw: unknown, ...changes: SiteChange[]): string[] => {
  const judged = judgeChanges(raw, changes, NOW);
  return judged.ok ? [] : judged.problems.map(({ code }) => code);
};

it("offers for each choice exactly what the configuration knows", () => {
  const words = ["low", "medium", "high", "max", "xhigh", "split", "ask", "propose", "never"];
  const chosen = SITE_SETTINGS.filter(({ options }) => options !== undefined);
  assert.equal(chosen.length, 7);
  for (const { path, options = [] } of chosen) {
    const valid = [...words, "labels", "always", "none"].filter(
      (word) =>
        !checkConfig(overlay(file(), [change(path, word)], NOW)).problems.some(
          (issue) => issue.path.endsWith(path) && /option|one of/iu.test(issue.message),
        ),
    );
    assert.deepEqual(new Set(valid), new Set(options), path);
  }
});

describe("settings changed on the website", () => {
  it("can be these and no others", () => {
    assert.deepEqual(SITE_SETTINGS.map(({ path, guard }) => `${path} ${guard}`).sort(), [
      "build.attempts cost",
      "build.corrections cost",
      "build.enabled gate",
      "build.max_open_prs cost",
      "build.max_replans cost",
      "build.order.bug none",
      "build.order.priorities none",
      "build.order.top none",
      "build.oversized gate",
      "build.plan_approval.labels gate",
      "build.plan_approval.mode gate",
      "limits.external.max_rounds_per_head.max cost",
      "limits.external.max_rounds_per_pr.max cost",
      "limits.fix.max_rounds_per_head.max cost",
      "limits.fix.max_rounds_per_pr.max cost",
      "limits.max_elapsed.max cost",
      "limits.review.max_rounds_per_head.max cost",
      "limits.review.max_rounds_per_pr.max cost",
      "limits.update.max_rounds_per_pr.max cost",
      ...["build", "fix", "plan", "resolve", "review"].flatMap((role) => [
        `roles.${role}.agents staff`,
        `roles.${role}.effort none`,
        `roles.${role}.failover staff`,
        `roles.${role}.model staff`,
      ]),
    ]);
  });

  it("start from a file that is valid", () => {
    assert.deepEqual(checkConfig(file()).problems, []);
    assert.deepEqual(codes({ version: 1 }, change("build.attempts", 1)), ["file"]);
  });

  it("reach the repository, or all of them, and leave the file alone", () => {
    const raw = file();
    const before = structuredClone(raw);
    const one = judgeChanges(raw, [change("roles.review.effort", "high")], NOW);
    assert.ok(one.ok);
    assert.equal(one.config.repos[SLUG]?.roles.review?.effort, "high");
    assert.equal(one.config.repos["octo-org/gadgets"]?.roles.review?.effort, undefined);
    const all = judgeChanges(raw, [change("build.attempts", 1, { repo: null })], NOW);
    assert.ok(all.ok);
    assert.deepEqual(
      Object.values(all.config.repos).map(({ build }) => build.attempts),
      [1, 1],
    );
    assert.deepEqual(raw, before);
  });

  it("are refused when the path, the repository or the value is not right", () => {
    for (const path of ["merge.mode", "build", "build.Attempts", "build.attempts.x", "", "mode"])
      assert.deepEqual(codes(file(), change(path, 1)), ["path"], path);
    for (const repo of ["__proto__", "constructor", "Octo-Org/Widgets", "octo-org/other"])
      assert.deepEqual(codes(file(), change("build.attempts", 1, { repo })), ["repository"], repo);
    for (const value of ["1", Number.NaN, 1.5, null, [1], {}])
      assert.deepEqual(codes(file(), change("build.attempts", value)), ["value"]);
    for (const value of [[{ agent: "beta", command: "x" }], [{}], "beta", [1]])
      assert.deepEqual(codes(file(), change("roles.fix.failover", value)), ["value"]);
    assert.deepEqual(codes(file(), change("build.attempts", 1), change("build.attempts", 2)), [
      "twice",
    ]);
    // Right in shape, and wrong for the schema.
    for (const value of [0, -1])
      assert.deepEqual(codes(file(), change("build.attempts", value)), ["conflict"]);
    assert.deepEqual(codes(file(), change("roles.fix.effort", "enormous")), ["conflict"]);
    assert.equal(codes(file(), change("roles.fix.agents", ["nobody"]))[0], "conflict");
  });

  it("name the change that does not fit", () => {
    const wrong = change("build.attempts", 0);
    const judged = judgeChanges(file(), [change("roles.fix.effort", "low"), wrong], NOW);
    assert.ok(!judged.ok);
    assert.deepEqual(judged.problems[0]?.change, wrong);
    assert.equal(JSON.stringify(judged.problems[0]?.sentence).includes("0"), false);
  });

  it("raise a limit only as far as the file says, also one that it does not write", () => {
    assert.deepEqual(codes(file(), change("build.attempts", 3)), ["limit"]);
    assert.deepEqual(codes(file(), change("build.attempts", 3, { repo: null })), [
      "limit",
      "limit",
    ]);
    const more = file({ max: { "build.attempts": 4, "limits.max_elapsed.max": "1d" } });
    assert.deepEqual(codes(more, change("build.attempts", 4)), []);
    assert.deepEqual(codes(more, change("build.attempts", 5)), ["limit"]);
    assert.deepEqual(codes(more, change("limits.max_elapsed.max", "24h")), []);
    assert.deepEqual(codes(more, change("limits.max_elapsed.max", "25h")), ["limit"]);
    // One repository has less than the others, and a change for all may not lift it.
    const less = file({}, { build: { attempts: 5 } }, { build: { attempts: 1 } });
    assert.deepEqual(codes(less, change("build.attempts", 2)), ["limit"]);
    assert.deepEqual(codes(less, change("build.attempts", 4, { repo: null })), []);
  });

  it("ask a person more, and less only where the file lets them", () => {
    const strict = {
      build: { oversized: "ask", plan_approval: { mode: "labels", labels: ["P0"] } },
    };
    const raw = file({}, strict);
    assert.deepEqual(codes(raw, change("build.oversized", "propose")), []);
    assert.deepEqual(codes(raw, change("build.plan_approval.mode", "always")), []);
    assert.deepEqual(codes(raw, change("build.plan_approval.labels", ["P0", "P1"])), []);
    assert.deepEqual(codes(raw, change("build.oversized", "split")), ["loosens"]);
    assert.deepEqual(codes(raw, change("build.plan_approval.mode", "never")), ["loosens"]);
    assert.deepEqual(codes(raw, change("build.plan_approval.labels", ["P1"])), ["loosens"]);
    assert.deepEqual(codes(raw, change("build.enabled", true)), ["loosens"]);
    const free = file({ loosen: ["build.oversized", "build.enabled"] }, strict);
    assert.deepEqual(codes(free, change("build.oversized", "split")), []);
    assert.deepEqual(codes(free, change("build.enabled", true)), []);
    const on = file({}, { build: { enabled: true } });
    assert.deepEqual(codes(on, change("build.enabled", false)), []);
  });

  it("give an agent only a model that the file lists for it", () => {
    const raw = file({ models: { alpha: ["model-a"], beta: ["model-a"] } });
    assert.deepEqual(codes(raw, change("roles.fix.model", "model-a")), []);
    assert.deepEqual(codes(raw, change("roles.fix.model", "--dangerous")), ["model"]);
    // The file gives beta this model already.
    assert.deepEqual(codes(raw, change("roles.fix.model", "model-b")), []);
    // A new agent would take over the model that the file meant for another one.
    assert.deepEqual(codes(raw, change("roles.fix.agents", ["gamma"])), ["model"]);
    assert.deepEqual(codes(raw, change("roles.review.agents", ["gamma"])), []);
    const backup = (model: string) =>
      change("roles.fix.failover", [{ agent: "alpha", model }, "gamma"]);
    assert.deepEqual(codes(raw, backup("model-a")), []);
    assert.deepEqual(codes(raw, backup("model-z")), ["model"]);
  });

  it("end at their time, and hold nothing while the file switches them off", () => {
    const ended = change("build.attempts", 1, { until: NOW });
    assert.deepEqual(overlay(file(), [ended], NOW), file());
    assert.deepEqual(codes(file({ enabled: false }), change("build.attempts", 1)), ["off"]);
    assert.deepEqual(codes(file({ enabled: false })), []);
  });

  it("never write a key that is not on the list", () => {
    const raw = file();
    const hostile = [
      change("__proto__.polluted", 1),
      change("build.attempts", 1, { repo: "__proto__" }),
      change("merge.mode", "direct", { repo: null }),
    ];
    assert.deepEqual(overlay(raw, hostile, NOW), raw);
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  });

  it("say where each value comes from", () => {
    const raw = file({}, { build: { attempts: 2 } }, { build: { corrections: 1 } });
    const here = change("build.attempts", 1);
    const forAll = change("build.corrections", 0, { repo: null });
    const sources = sourcesOf(raw, [here, forAll], NOW);
    const of = (repo: string | null, path: string) => {
      const found = sources.find((one) => one.repo === repo && one.path === path);
      return [found?.source, found?.covers, found?.beaten];
    };
    assert.deepEqual(of(SLUG, "build.attempts"), ["website", true, false]);
    assert.deepEqual(of("octo-org/gadgets", "build.attempts"), ["file", false, false]);
    // The file writes a value of its own for this repository.
    assert.deepEqual(of(SLUG, "build.corrections"), ["file", false, true]);
    assert.deepEqual(of("octo-org/gadgets", "build.corrections"), ["website", false, false]);
    assert.deepEqual(of(SLUG, "build.oversized"), ["default", false, false]);
  });

  it("need limits, gates and agents that are there", () => {
    const problems = (changes: object) =>
      checkConfig(file(changes)).problems.map(({ path }) => path);
    assert.deepEqual(problems({ max: { "merge.mode": 1 } }).length, 1);
    assert.deepEqual(problems({ max: { "build.enabled": 1 } }).length, 1);
    assert.deepEqual(problems({ loosen: ["build.attempts"] }).length, 1);
    assert.deepEqual(problems({ models: { nobody: ["model-a"] } }).length, 1);
    assert.deepEqual(problems({ accounts: ["alice"] }).length, 1);
  });
});
