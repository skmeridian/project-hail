import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkConfig as checkWith,
  flattenSettings,
  formatConfigCheck,
  HIDDEN,
  isSecretLike,
} from "../../src/config/check.js";
import { minimal } from "./fixtures.js";
import { staffingOf } from "../../src/cli/compose/staffing.js";

const checkConfig = (source: unknown) => checkWith(source, staffingOf);
const NOBODY = "resolve: nobody; a conflict with the base branch goes to a person";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const example = (name: string): string => readFileSync(path.join(root, "examples", name), "utf8");

const valueOf = (settings: readonly { path: string; value: string }[], at: string) =>
  settings.find((setting) => setting.path === at)?.value;

describe("checkConfig", () => {
  it("reports the effective values of every repository, overrides applied", () => {
    const check = checkConfig(example("full.yaml"));
    assert.equal(check.ok, true);
    assert.deepEqual(check.problems, []);
    assert.deepEqual(Object.keys(check.effective), [
      "octo-org/widgets",
      "octo-org/gadgets",
      "octo-group/tools/gears",
    ]);
    const widgets = check.effective["octo-org/widgets"] ?? [];
    const gadgets = check.effective["octo-org/gadgets"] ?? [];
    const gears = check.effective["octo-group/tools/gears"] ?? [];
    assert.equal(valueOf(widgets, "merge.mode"), '"direct"');
    assert.equal(valueOf(gadgets, "merge.mode"), '"manual"');
    assert.equal(valueOf(gadgets, "merge.strategy"), '"squash"', "inherited from defaults");
    assert.equal(valueOf(gears, "mode"), '"shadow"');
    assert.equal(valueOf(widgets, "limits.review.max_rounds_per_pr.max"), "10");
    assert.equal(valueOf(widgets, "trust.maintainers[1].id"), '"1002"');
    assert.equal(valueOf(widgets, "trust.maintainers[1].login"), '"bob"');
    assert.equal(valueOf(widgets, 'authz.permissions["command.review"]'), '"contributor"');
    assert.equal(valueOf(widgets, "external_review.reviewers"), '["second-opinion"]');
    assert.equal(valueOf(gears, "external_review.reviewers"), "[]");
    assert.equal(valueOf(check.installation, "jobs.concurrency"), "3");
  });

  it("refuses a reviewer named by login: a verdict is trusted by account id", () => {
    const reviewer = (accounts: unknown) =>
      checkConfig(minimal({ reviewers: { second: { type: "native-review", accounts } } }));
    assert.equal(reviewer(["5150", { id: "5151", login: "review-service" }]).ok, true);
    const refused = reviewer(["review-service"]);
    assert.deepEqual(
      refused.problems.map((problem) => problem.path),
      ["reviewers.second.accounts[0]"],
    );
    assert.match(refused.problems[0]?.message ?? "", /stable id .* not a login/u);
    assert.equal(
      checkConfig(minimal({ reviewers: { second: { type: "native-review", logins: ["5150"] } } }))
        .ok,
      false,
    );
  });

  it("refuses unknown keys and reports every problem without throwing", () => {
    const check = checkConfig(minimal({ jobs: { concurency: 3 }, colour: "blue" }));
    assert.equal(check.ok, false);
    assert.deepEqual(check.problems.map((problem) => problem.path).sort(), [
      "colour",
      "jobs.concurency",
    ]);
    assert.deepEqual(check.effective, {});
    assert.match(formatConfigCheck(check), /NOT valid\nproblems \(2\):/u);
    assert.equal(checkConfig("version: [").ok, false);
  });

  it("never echoes the value of a secret-like setting", () => {
    const check = checkConfig(
      example("full.yaml").replace(
        /^secrets:$/mu,
        [
          "observability:",
          "  metrics:",
          "    exporter: otlp",
          "    endpoint: https://collector.example.test/v1/metrics",
          "    headers: { authorization: '${secret:collector_token}' }",
          "secrets:",
          "  collector_token: env:HAIL_COLLECTOR_TOKEN",
        ].join("\n"),
      ),
    );
    assert.equal(valueOf(check.installation, "forges.main.webhook.secret"), HIDDEN);
    assert.equal(valueOf(check.installation, "forges.main.auth.private_key"), HIDDEN);
    assert.equal(valueOf(check.installation, "forges.main.operator_token"), HIDDEN);
    assert.equal(valueOf(check.installation, "observability.metrics.headers"), HIDDEN);
    assert.equal(
      valueOf(check.installation, "secrets.app_key"),
      '"file:/run/secrets/hail-app-key.pem"',
      "a declaration names a source, not a value",
    );
    assert.equal(valueOf(check.installation, "secrets.internal_token.command"), HIDDEN);
    const text = formatConfigCheck(check);
    for (const name of ["collector_token}", "webhook_secret}", "internal_token}"]) {
      assert.ok(!text.includes(`\${secret:${name}`), `a reference to ${name} was printed`);
    }
    assert.match(text, /^configuration loads\n/u);
    assert.match(text, /\nrepo octo-org\/gadgets:\n/u);
    assert.ok(!text.includes("\r"));
  });

  it("hides by setting name, and anything shaped like a credential wherever it sits", () => {
    assert.equal(isSecretLike(["forges", "main", "auth", "client_secret"]), true);
    assert.equal(isSecretLike(["secrets", "providers", "aws", "access_key_id"]), true);
    assert.equal(isSecretLike(["observability", "traces", "headers", "x-team"]), true);
    assert.equal(isSecretLike(["security", "secret_scan", "entropy"]), false);
    assert.equal(isSecretLike(["agents", "beta", "auth", "api_key_env"]), false);
    const fake = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    assert.deepEqual(flattenSettings({ note: fake, list: [fake, "plain"], token: [1] }), [
      { path: "note", value: HIDDEN },
      { path: "list", value: `[${HIDDEN}, "plain"]` },
      { path: "token", value: HIDDEN },
    ]);
  });

  it("warns about a turn that is shorter than checks and a review take, where the merge order applies", () => {
    const warned = (queue: object, mode = "live", merge = "direct"): boolean => {
      const check = checkConfig(
        minimal({ repos: { "octo-org/widgets": { mode, merge: { mode: merge }, queue } } }),
      );
      assert.deepEqual(check.problems, []);
      return check.warnings.some(({ path: at }) => at.endsWith("queue.conflict_wait"));
    };
    assert.equal(warned({ conflict_wait: "14m" }), true);
    assert.equal(warned({ conflict_wait: "15m" }), false);
    assert.equal(warned({}), false);
    assert.equal(warned({ conflict_wait: "5m", conflict_order: "off" }), false);
    assert.equal(warned({ conflict_wait: "5m" }, "shadow"), false);
    assert.equal(warned({ conflict_wait: "5m" }, "live", "manual"), false);
  });

  it("warns when the only agent that may review is one that fixes", () => {
    const one = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
    const warned = (defaults: Record<string, unknown>): boolean => {
      const base = minimal();
      const agents = { helper: one, second: { ...one, adapter: "other-cli" } };
      const all = { ...(base["defaults"] as Record<string, unknown>), ...defaults };
      const check = checkConfig({ ...base, agents, defaults: all });
      assert.equal(check.ok, true);
      return check.warnings.some((warning) => warning.path.endsWith("distinct_from_fixer"));
    };
    const roles = (review: object, fix: object) => ({ roles: { review, fix } });
    const helper = { agents: ["helper"] };
    const both = { agents: ["helper", "second"] };
    assert.equal(warned(roles(helper, helper)), true);
    assert.equal(warned(roles({ ...helper, failover: ["helper"] }, helper)), true);
    assert.equal(warned(roles({ ...both, pinned: "helper" }, both)), true);
    assert.equal(warned(roles(helper, both)), true, "helper may be the one that fixes");
    assert.equal(warned(roles(both, helper)), false);
    assert.equal(warned(roles({ ...helper, failover: ["second"] }, helper)), false);
    assert.equal(warned(roles({ agents: ["second"] }, helper)), false);
    assert.equal(
      warned(
        roles(
          { agents: ["second"], when: [{ labels: ["bug"], agents: ["helper"] }] },
          { agents: ["helper"] },
        ),
      ),
      true,
      "a rule that names only the fixer",
    );
    assert.equal(warned({ ...roles(helper, helper), fix: { enabled: false } }), false);
    for (const [value, warns] of [
      ["require", true],
      [true, true],
      ["prefer", false],
      ["off", false],
      [false, false],
    ] as const) {
      const settings = { ...roles(helper, helper), review: { distinct_from_fixer: value } };
      assert.equal(warned(settings), warns, String(value));
    }
  });

  it("compares the model families that are written down, and says when it cannot tell", () => {
    const cli = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
    const noted = (fixer: object, reviewer: Record<string, unknown>): string[] => {
      const base = minimal();
      const check = checkConfig({
        ...base,
        agents: { helper: { ...cli, ...fixer }, second: { ...cli, family: "Acme" }, third: cli },
        reviewers: { outside: reviewer },
        defaults: {
          ...(base["defaults"] as Record<string, unknown>),
          external_review: { reviewers: ["outside"] },
        },
      });
      assert.equal(check.ok, true, JSON.stringify(check.problems));
      const families = check.notes.filter((note) =>
        note.path.endsWith("external_review.reviewers"),
      );
      return families.map((note) => note.message.split(" ").slice(0, 2).join(" "));
    };
    const hosted = { type: "comment-pattern", accounts: ["5150"], approve_pattern: "^ok" };
    const acme = { family: "acme" };
    assert.deepEqual(noted(acme, { ...hosted, family: "ACME" }), ["outside and"]);
    assert.deepEqual(noted(acme, { ...hosted, family: "other" }), []);
    assert.deepEqual(noted(acme, hosted), ["cannot tell"]);
    assert.deepEqual(noted({}, { ...hosted, family: "acme" }), ["cannot tell"]);
    assert.deepEqual(noted({}, hosted), [], "nobody asked");
    assert.deepEqual(noted(acme, { type: "agent", agents: ["second"] }), ["outside and"]);
    assert.deepEqual(noted(acme, { type: "agent", agents: ["third"] }), ["cannot tell"]);
    assert.deepEqual(noted(acme, { type: "native-review", accounts: ["1002"] }), [], "a person");
    const base = minimal();
    const ruled = checkConfig({
      ...base,
      agents: { helper: cli, second: { ...cli, family: "acme" } },
      reviewers: { outside: { type: "agent", agents: ["second"] } },
      defaults: {
        ...(base["defaults"] as Record<string, unknown>),
        roles: {
          review: { agents: ["helper"] },
          fix: { agents: ["helper"], when: [{ labels: ["bug"], agents: ["second"] }] },
        },
        external_review: { reviewers: ["outside"] },
      },
    });
    assert.match(
      ruled.notes.find((note) => note.path.endsWith("external_review.reviewers"))?.message ?? "",
      /model family acme/u,
    );
  });

  it("lists the agents of an external reviewer with its rules, while the stage runs", () => {
    const one = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
    const lines = (review: object) => {
      const base = minimal();
      const second = { type: "agent", agents: ["b", "c"], rotate_every_rounds: 1 };
      const defaults = {
        ...(base["defaults"] as Record<string, unknown>),
        ...{ roles: { review: { agents: ["a"] } }, fix: { enabled: false } },
        ...{ external_review: { reviewers: ["second"] }, review },
      };
      const agents = { a: one, b: one, c: one };
      const check = checkConfig({ ...base, agents, reviewers: { second }, defaults });
      assert.deepEqual(check.problems, []);
      return check.agents["octo-org/widgets"];
    };
    assert.deepEqual(lines({ external: "required" }), [
      "review: a",
      NOBODY,
      "external (second): b, c (rotates every round); not the agent that wrote the change: require; not the agent that did the internal review: prefer",
      "plan: a; the agents of review; nothing runs this role yet",
    ]);
    assert.deepEqual(lines({ external: "off" }), [
      "review: a",
      NOBODY,
      "plan: a; the agents of review; nothing runs this role yet",
    ]);
  });

  it("lists who takes each role, and says when independence or rotation cannot be had", () => {
    const one = { type: "cli", adapter: "example-cli", auth: { mode: "subscription" } };
    const slug = "octo-org/widgets";
    const staffed = (review: object, fix: object, apart?: string) => {
      const base = minimal();
      const defaults = {
        ...(base["defaults"] as Record<string, unknown>),
        roles: { review, fix },
        ...(apart === undefined ? {} : { fix: { distinct_from_reviewer: apart } }),
      };
      const [b, c] = ["second-cli", "third-cli"].map((adapter) => ({ ...one, adapter }));
      const check = checkConfig({ ...base, agents: { a: one, b, c }, defaults });
      assert.deepEqual(check.problems, []);
      const at = (issues: typeof check.notes) =>
        issues
          .map(({ path: where }) => where.replace(`repos["${slug}"].`, ""))
          // What is said about the checks of a repository is not about its agents.
          .filter((where) => !where.startsWith("checks."));
      return {
        check,
        lines: check.agents[slug],
        warnings: at(check.warnings),
        notes: at(check.notes),
      };
    };
    const turning = (...agents: string[]) => ({ agents, rotate_every_rounds: 1 });

    const three = staffed(turning("a", "b", "c"), { ...turning("b", "a", "c"), failover: ["c"] });
    assert.deepEqual(three.lines, [
      "review: a, b, c (rotates every round); not the agent that wrote the change: require",
      "fix: b, a, c (rotates every round); failover c; not the agent that raised the findings: prefer",
      "resolve: b, a, c (in order of preference, no rotation); failover c; the agents of fix",
      "plan: a, b, c (rotates every round); the agents of review; nothing runs this role yet",
      "build: b, a, c (rotates every round); failover c; the agents of fix; nothing runs this role yet",
    ]);
    assert.deepEqual([three.warnings, three.notes], [[], []]);
    assert.match(
      formatConfigCheck(three.check),
      /\nagents of octo-org\/widgets:\n {2}review: a, b, c/u,
    );

    const two = staffed(turning("a", "b"), turning("a", "b"));
    assert.deepEqual(two.warnings, []);
    assert.deepEqual(two.notes, [
      "roles.review.rotate_every_rounds",
      "roles.fix.rotate_every_rounds",
    ]);
    assert.ok(two.check.notes.some(({ message }) => message.startsWith("never reaches b ")));

    const alone = { agents: ["a"] };
    assert.deepEqual(staffed(turning("b", "c"), alone, "require").warnings, []);
    // The only reviewer raises every finding, so the only fixer could never answer one.
    assert.deepEqual(staffed(alone, alone, "require").warnings, ["fix.distinct_from_reviewer"]);
    assert.deepEqual(staffed(alone, alone).notes, ["fix.distinct_from_reviewer"]);
    // The reviewer is pinned and the fixer must differ from it, so it never reviews its own fix.
    const pinned = staffed({ agents: ["a", "b"], pinned: "a" }, { agents: ["a", "b"] }, "require");
    assert.deepEqual([pinned.warnings, pinned.notes], [[], []]);
    assert.equal(
      pinned.lines?.[1],
      "fix: a, b (in order of preference, no rotation); not the agent that raised the findings: require",
    );
  });

  it("warns about a declared secret nothing refers to and a repository this instance does not own", () => {
    const check = checkConfig(
      minimal({
        secrets: { spare: "env:HAIL_SPARE" },
        routing: { owned_repos: [] },
      }),
    );
    assert.equal(check.ok, true);
    assert.deepEqual(
      check.warnings.map((warning) => warning.path),
      [
        "secrets.spare",
        'repos["octo-org/widgets"].review.distinct_from_fixer',
        'repos["octo-org/widgets"]',
      ],
    );
    const full = checkConfig(example("full.yaml"));
    // Its conditions that this version does not check, one line for each outcome.
    const widgets = 'repos["octo-org/widgets"]';
    assert.deepEqual(
      full.warnings.map((warning) => warning.path),
      [
        `${widgets}.security.risky_changes.lockfile-only`,
        `${widgets}.authz.roles.maintainer.teams`,
        // A title for the merge commit, which Hail sends to GitHub only.
        'repos["octo-group/tools/gears"].merge.title_template',
      ],
    );
    assert.deepEqual(
      full.notes.map((note) => note.path),
      ['repos["octo-group/tools/gears"].review.external', 'repos["octo-group/tools/gears"].forge'],
    );
  });
});
