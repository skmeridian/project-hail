import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../../src/config/parse.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const inDefaults = (sections: Raw): Raw => {
  const base = minimal();
  return { ...base, defaults: { ...(base["defaults"] as Raw), ...sections } };
};

describe("security", () => {
  it("scans by default and blocks introduced vulnerabilities from high upwards, failing closed", () => {
    const { security } = widgets(minimal());
    assert.equal(security.secret_scan.scan_pull_requests, true);
    assert.equal(security.secret_scan.entropy, true);
    assert.deepEqual(security.vulnerabilities, {
      sources: [],
      block_severity: "high",
      block_preexisting: false,
      required: true,
      max_age: "24h",
    });
    assert.deepEqual(security.risky_changes, []);
  });

  it("cannot switch the scan of the bot's own pushes off", () => {
    assertIssue(
      inDefaults({ security: { secret_scan: { enabled: false } } }),
      "defaults.security.secret_scan.enabled",
      /unknown key/u,
    );
  });

  it("accepts sources, allowances and risky-change rules", () => {
    const security = {
      secret_scan: {
        allow: [
          {
            path: "docs/examples/**",
            rule: "assigned-secret",
            reason: "documentation placeholders",
          },
        ],
      },
      vulnerabilities: {
        block_severity: "moderate",
        sources: [
          { type: "forge-alerts" },
          {
            type: "command",
            name: "audit",
            run: ["pnpm", "audit", "--json"],
            format: "pnpm-audit",
          },
          {
            type: "command",
            name: "scanner",
            run: ["example-scan", "--json"],
            mapping: { items: "results", id: "id", severity: "level" },
          },
        ],
      },
      risky_changes: [
        { id: "ci", paths: [".ci/**"], action: "require-approval" },
        {
          id: "lockfile",
          detect: "lockfile-without-manifest",
          action: "finding",
          severity: "BLOCKER",
        },
      ],
    };
    assert.equal(widgets(inDefaults({ security })).security.vulnerabilities.sources.length, 3);
  });

  it("rejects incomplete rules", () => {
    const at = "defaults.security";
    assertIssue(
      inDefaults({ security: { secret_scan: { allow: [{ reason: "because" }] } } }),
      `${at}.secret_scan.allow[0]`,
      /path or rule/u,
    );
    assertIssue(
      inDefaults({ security: { secret_scan: { allow: [{ path: "a/**" }] } } }),
      `${at}.secret_scan.allow[0].reason`,
      /./u,
    );
    assertIssue(
      inDefaults({
        security: {
          vulnerabilities: { sources: [{ type: "command", name: "audit", run: ["audit"] }] },
        },
      }),
      `${at}.vulnerabilities.sources[0]`,
      /exactly one of format and mapping/u,
    );
    assertIssue(
      inDefaults({
        security: {
          vulnerabilities: {
            sources: [{ type: "command", name: "audit", run: "pnpm audit", format: "pnpm-audit" }],
          },
        },
      }),
      `${at}.vulnerabilities.sources[0].run`,
      /./u,
    );
    assertIssue(
      inDefaults({ security: { risky_changes: [{ id: "x", action: "finding" }] } }),
      `${at}.risky_changes[0]`,
      /exactly one of paths and detect/u,
    );
    assertIssue(
      inDefaults({ security: { vulnerabilities: { block_severity: "urgent" } } }),
      `${at}.vulnerabilities.block_severity`,
      /./u,
    );
  });
});

describe("checks and merge", () => {
  it("accepts every strategy and mode and nothing else", () => {
    for (const strategy of ["squash", "merge", "rebase", "fast-forward"]) {
      assert.equal(widgets(inDefaults({ merge: { strategy } })).merge.strategy, strategy);
    }
    for (const mode of ["direct", "auto-merge", "queue", "manual", "dry-run"]) {
      assert.equal(widgets(inDefaults({ merge: { mode } })).merge.mode, mode);
    }
    assertIssue(inDefaults({ merge: { strategy: "force" } }), "defaults.merge.strategy", /./u);
    assertIssue(inDefaults({ merge: { mode: "yolo" } }), "defaults.merge.mode", /./u);
  });

  it("validates windows, time zones and freezes", () => {
    const merge = {
      timezone: "Europe/Amsterdam",
      windows: [{ days: ["mon", "tue"], from: "09:00", to: "17:30" }],
      freeze: [
        { from: "2027-01-01T00:00:00Z", to: "2027-01-03T00:00:00+01:00", reason: "holiday" },
      ],
    };
    assert.equal(widgets(inDefaults({ merge })).merge.windows.length, 1);
    const at = "defaults.merge";
    assertIssue(
      inDefaults({ merge: { windows: [{ days: ["mon"], from: "9:00", to: "17:00" }] } }),
      `${at}.windows[0].from`,
      /time/u,
    );
    assertIssue(
      inDefaults({ merge: { windows: [{ days: ["someday"], from: "09:00", to: "17:00" }] } }),
      `${at}.windows[0].days[0]`,
      /./u,
    );
    assertIssue(
      inDefaults({ merge: { timezone: "Mars/Olympus" } }),
      `${at}.timezone`,
      /time zone/u,
    );
    assertIssue(
      inDefaults({
        merge: {
          freeze: [{ from: "2027-01-03T00:00:00Z", to: "2027-01-01T00:00:00Z", reason: "x" }],
        },
      }),
      `${at}.freeze[0]`,
      /before/u,
    );
    assertIssue(
      inDefaults({
        merge: { freeze: [{ from: "tomorrow", to: "2027-01-01T00:00:00Z", reason: "x" }] },
      }),
      `${at}.freeze[0].from`,
      /./u,
    );
  });

  it("limits commit templates to known placeholders", () => {
    assert.ok(parseConfig(inDefaults({ merge: { title_template: "{title} (#{number})" } })));
    assertIssue(
      inDefaults({ merge: { title_template: "{branch}" } }),
      "defaults.merge.title_template",
      /placeholders/u,
    );
  });

  it("treats no checks as not green unless told otherwise, and takes commands as argument arrays", () => {
    const checks = {
      required: ["build", "test-*", { name: "deploy-preview", source: "ci-app[bot]" }],
      ignore: ["optional-*"],
      commands: [{ name: "test", run: ["pnpm", "test"] }],
    };
    const resolved = widgets(inDefaults({ checks })).checks;
    assert.equal(resolved.allow_no_checks, false);
    assert.equal(resolved.skipped_passes, false);
    assert.deepEqual(resolved.required[2], { name: "deploy-preview", source: "ci-app[bot]" });
    assertIssue(
      inDefaults({ checks: { required: [{ name: "build" }] } }),
      "defaults.checks.required[0].source",
      /./u,
    );
    assert.equal(resolved.use_branch_protection, true);
    assert.deepEqual(resolved.commands, [{ name: "test", run: ["pnpm", "test"], timeout: "15m" }]);
    assert.deepEqual(resolved.publish, { enabled: true, review: "hail/review", gate: "hail/gate" });
    assertIssue(
      inDefaults({ checks: { commands: [{ name: "test", run: "pnpm test" }] } }),
      "defaults.checks.commands[0].run",
      /./u,
    );
  });

  it("only lets the gate be made stricter", () => {
    assert.ok(parseConfig(inDefaults({ gate: { on_unreadable: { "checks-green": "refuse" } } })));
    assertIssue(
      inDefaults({ gate: { on_unreadable: { "checks-green": "pass" } } }),
      "defaults.gate.on_unreadable.checks-green",
      /./u,
    );
    assertIssue(
      inDefaults({ gate: { predicates: ["consent"] } }),
      "defaults.gate.predicates",
      /unknown key/u,
    );
  });

  it("binds a status-check reviewer to a stable producer id, never to a name", () => {
    const load = (source?: string): unknown =>
      parseConfig(
        minimal({
          reviewers: {
            ci: {
              type: "status-check",
              check: "review",
              ...(source === undefined ? {} : { source }),
            },
          },
        }),
      );
    for (const good of [
      "app:4242",
      "app:4242:workflow:.github/workflows/review.yml",
      "user:77",
      "user:01234567-89ab-4def-8123-456789abcdef",
    ]) {
      assert.ok(load(good), good);
    }
    for (const bad of [undefined, "", "4242", "review-service", "app:review-service", "user:bob"]) {
      assert.throws(() => load(bad), /reviewers\.ci\.source/u, String(bad));
    }
  });

  it("adds a hidden marker to a summon unless told not to", () => {
    const load = (extra: Raw): unknown =>
      parseConfig(
        minimal({
          reviewers: {
            second: {
              type: "comment-pattern",
              accounts: [{ id: "77" }],
              approve_pattern: "^ok",
              ...extra,
            },
          },
        }),
      ).reviewers["second"];
    assert.equal((load({}) as Raw)["summon_marker"], "hidden");
    assert.equal((load({ summon_marker: "none" }) as Raw)["summon_marker"], "none");
    assert.throws(() => load({ summon_marker: "off" }), /summon_marker/u);
  });

  it("refuses a summon that is only a mention, which can start work instead of a review", () => {
    const load = (summon_comment: string): unknown =>
      parseConfig(
        minimal({
          reviewers: {
            second: {
              type: "comment-pattern",
              accounts: [{ id: "77" }],
              approve_pattern: "^ok",
              summon_comment,
            },
          },
        }),
      );
    for (const bare of ["@helper", " @helper\n", "@helper {head}", "@helper, @other-bot!"]) {
      assert.throws(() => load(bare), /reviewers\.second\.summon_comment/u, bare);
    }
    for (const good of [
      "@helper review",
      "@helper\r\nreview {head}",
      "/helper review",
      "bugbot run",
    ]) {
      assert.ok(load(good), good);
    }
  });

  it("checks the external reviewer chain against the configured reviewers", () => {
    const reviewers = {
      second: { type: "native-review", accounts: [{ id: "77", login: "bob" }] },
      ci: {
        type: "status-check",
        check: "example/review",
        source: "app:4242",
        summon_identity: "operator",
      },
    };
    const chain = (external_review: Raw): Raw => ({
      ...inDefaults({ external_review }),
      reviewers,
    });
    assert.ok(parseConfig(chain({ reviewers: ["second"] })));
    assertIssue(
      chain({ reviewers: ["third"] }),
      "defaults.external_review.reviewers[0]",
      /not configured under reviewers/u,
    );
    assertIssue(
      chain({ reviewers: ["second"], mode: "quorum" }),
      "defaults.external_review.quorum",
      /required in quorum mode/u,
    );
    assertIssue(
      chain({ reviewers: ["second"], mode: "quorum", quorum: 2 }),
      "defaults.external_review.quorum",
      /never be met/u,
    );
    assertIssue(
      chain({ reviewers: ["second"], mode: "any", rotate_every_rounds: 1 }),
      "defaults.external_review.rotate_every_rounds",
      /one reviewer per commit/u,
    );
    assert.ok(parseConfig(chain({ reviewers: ["second"], rotate_every_rounds: 1 })));
    assertIssue(
      chain({ reviewers: ["ci"] }),
      "defaults.external_review.reviewers[0]",
      /operator_token/u,
    );
  });

  it("requires distinct command tags", () => {
    assertIssue(
      inDefaults({ commands: { review: "bot:fix" } }),
      "defaults.commands.review",
      /distinct/u,
    );
    assertIssue(inDefaults({ commands: { fix: "bot fix" } }), "defaults.commands.fix", /one word/u);
    assertIssue(
      inDefaults({ commands: { unhold: "bot:extend" } }),
      "defaults.commands.unhold",
      /distinct/u,
    );
    assertIssue(
      inDefaults({ commands: { clear_review: "bot:review" } }),
      "defaults.commands.clear_review",
      /distinct/u,
    );
  });

  it("keeps the words of consent apart from the commands", () => {
    const own = { mode: "command", on: "own:on", off: "own:off" };
    const clash = (consent: object | undefined, fix: string): unknown =>
      inDefaults({ ...(consent === undefined ? {} : { consent }), commands: { fix } });
    for (const raw of [
      clash(own, "own:on"),
      clash(own, "Own:Off"),
      // Both are heard whatever gives consent.
      clash(undefined, "bot:off"),
      clash(undefined, "bot:on"),
    ]) {
      assertIssue(raw, "defaults.commands.fix", /same tag as consent\.o/u);
    }
    parseConfig(clash(own, "bot:off"));
  });

  it("gives no other command a word that always holds", () => {
    for (const unhold of ["bot:hold", "Bot:Hold-Merge"]) {
      assertIssue(
        inDefaults({ commands: { hold: "own:hold", unhold } }),
        "defaults.commands.unhold",
        /holds a pull request/u,
      );
    }
    parseConfig(inDefaults({ commands: { hold: "bot:hold", unhold: "own:go" } }));
  });

  it("refuses a hold word that another word begins with", () => {
    const own = { default_hold_words: false, hold: "x", unhold: "go" };
    for (const [patch, other] of [
      [{ commands: { ...own, fix: "x:fix" } }, "commands.fix"],
      [{ commands: { ...own, retry: "X.retry" } }, "commands.retry"],
      [{ commands: { ...own, require_evidence: "x:evidence" } }, "commands.require_evidence"],
      [{ commands: own, consent: { mode: "command", on: "x:on" } }, "consent.on"],
      [{ commands: { ...own, hold: "bot" } }, "consent.off"],
      [{ commands: { ...own, hold: "hail" } }, "markers.prefix"],
    ] as const) {
      assertIssue(
        inDefaults(patch),
        "defaults.commands.hold",
        new RegExp(`and ${other} begins`, "u"),
      );
    }
    // Another word, not the same one with something behind it.
    parseConfig(
      inDefaults({ commands: { ...own, fix: "x-fix", review: "xreview", retry: "y:x" } }),
    );

    const behindDefault = { hold: "own:hold", unhold: "bot:hold:off" };
    assertIssue(
      inDefaults({ commands: behindDefault }),
      "defaults.commands.unhold",
      /while commands\.default_hold_words is true/u,
    );
    parseConfig(inDefaults({ commands: { ...behindDefault, default_hold_words: false } }));
    parseConfig(inDefaults({}));
  });

  it("switches the default hold words off only for a word of one's own", () => {
    for (const hold of [undefined, "bot:hold", "BOT:hold-merge"]) {
      assertIssue(
        inDefaults({ commands: { default_hold_words: false, ...(hold ? { hold } : {}) } }),
        "defaults.commands.default_hold_words",
        /another word/u,
      );
    }
    const commands = { default_hold_words: false, hold: "own:hold" };
    parseConfig(inDefaults({ commands }));
    assertIssue(
      inDefaults({ commands: { ...commands, fix: "bot:hold" } }),
      "defaults.commands.fix",
      /holds a pull request/u,
    );
  });
});
