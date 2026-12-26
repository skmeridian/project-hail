import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { authorize } from "../../../src/authz/matrix.js";
import { resolveRole } from "../../../src/authz/roles.js";
import {
  externalReviewerIds,
  toAuthzOptions,
  toTrustPolicy,
  trustedPeople,
  trustedPeopleIds,
} from "../../../src/cli/compose/access.js";
import {
  toJanitorPolicy,
  toPolicyPlugins,
  toQueueLimits,
  toRetentionDays,
  toRetryPolicy,
  toClaimLimits,
  toSecretDeclarations,
  toMemoryGate,
  toWorkerCaps,
} from "../../../src/cli/compose/host.js";
import {
  toBudgetRules,
  toChecksConfig,
  toConsentPolicy,
  toExhaustionConfig,
  toMergeConfig,
  toSyncSettings,
  utcOffsetMinutes,
} from "../../../src/cli/compose/loop.js";
import { formatThreadKey } from "../../../src/util/threadKey.js";
import { parseConfig, parseConfigText } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { RepoConfig } from "../../../src/config/types.js";
import { DEFAULT_MAX_REQUEUES } from "../../../src/core/storeTypes.js";
import type { ForgeCapabilities } from "../../../src/forge/types.js";
import { isTrustedAuthor } from "../../../src/pipeline/trust.js";
import { minimal } from "../../config/fixtures.js";
import { FULL_CAPABILITIES } from "../../fakes/codeHost/options.js";
import { parseDuration } from "../../../src/util/duration.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const config = parseConfigText(readFileSync(path.join(root, "examples", "full.yaml"), "utf8"));

function repoOf(slug: string): RepoConfig {
  const repo = configFor(config, slug);
  assert.ok(repo, `${slug} is missing from examples/full.yaml`);
  return repo;
}
const widgets = repoOf("octo-org/widgets");
const gadgets = repoOf("octo-org/gadgets");
const gears = repoOf("octo-group/tools/gears");
const NO_FACTS = { forgePermission: null, teams: [] };

describe("externalReviewerIds", () => {
  it("gives the account ids of the reviewers the repository lists, at any stage strength", () => {
    const account = (id: string) => ({
      type: "native-review",
      accounts: [{ id, login: "helper" }],
    });
    const loaded = parseConfig({
      ...minimal(),
      reviewers: { first: account("9001"), second: account("9002"), unused: account("9003") },
      repos: {
        "octo-org/widgets": {
          external_review: { reviewers: ["first", "second"] },
          review: { external: "advisory" },
        },
      },
    });
    const repo = configFor(loaded, "octo-org/widgets");
    assert.ok(repo);
    assert.deepEqual(externalReviewerIds(loaded, repo), ["9001", "9002"]);
  });
});

describe("toAuthzOptions", () => {
  const options = toAuthzOptions(config, widgets);

  it("hands the authorization module account ids, never logins", () => {
    const { sources } = options.command;
    assert.deepEqual(sources.users.maintainer, ["1001", "1002"]);
    assert.deepEqual(sources.users.contributor, ["1003"]);
    assert.deepEqual(sources.users.operator, ["1001"]);
    assert.deepEqual(sources.blocked, ["1666"]);
    assert.deepEqual(sources.botIds, ["4000", "4242"]);
    assert.deepEqual(sources.teams, [{ team: "widget-maintainers", role: "maintainer" }]);
    assert.equal(sources.forgePermission, null);
    assert.ok(!JSON.stringify(sources).includes("alice"));
  });

  it("decides by id: a matching login with another id holds no role", () => {
    const { sources, matrix } = options.command;
    const role = (id: string, login: string) => resolveRole({ id, login }, sources, NO_FACTS).role;
    assert.equal(role("1002", "renamed-bob"), "maintainer");
    assert.equal(role("9999", "bob"), "none");
    assert.equal(role("1666", "mallory"), "none");
    assert.equal(authorize("command.review", role("1003", "carol"), matrix).allowed, true);
    assert.equal(authorize("command.fix", role("1003", "carol"), matrix).allowed, false);
    assert.equal(authorize("opt-in", role("1003", "carol"), matrix).allowed, false);
  });

  it("maps rate limits, the fork policy and the denial notice", () => {
    assert.deepEqual(options.rateLimits, {
      perActor: { max: 6, windowMs: 3_600_000 },
      perPr: { max: 30, windowMs: 3_600_000 },
    });
    assert.equal(options.outsidePrs, "review-only-after-maintainer-opt-in");
    assert.equal(options.denialNotice, "once");
    assert.equal(options.command.edited, "ignore");
  });

  it("maps an enabled forge permission source and always lists the bot's own account id", () => {
    const raw = minimal();
    const defaults = raw["defaults"] as Record<string, unknown>;
    const loaded = parseConfig({
      ...raw,
      defaults: { ...defaults, authz: { forge_permission: { enabled: true, write: "none" } } },
    });
    const repo = configFor(loaded, "octo-org/widgets");
    assert.ok(repo);
    const { sources } = toAuthzOptions(loaded, repo).command;
    assert.deepEqual(sources.forgePermission, {
      admin: "maintainer",
      maintain: "maintainer",
      write: "none",
      triage: "none",
      read: "none",
      none: "none",
    });
    // Every forge has a bot id, so the bot is always among the accounts that never command.
    assert.deepEqual(sources.botIds, ["4000"]);
  });
});

describe("trustedPeople", () => {
  const base = minimal();
  const loaded = parseConfig({
    ...base,
    forges: {
      main: {
        ...(base["forges"] as Record<string, object>)["main"],
        bot_login: "hail-bot[bot]",
        foreign_bots: [{ id: "1002", login: "old-bot" }, "4242"],
      },
    },
    defaults: {
      ...(base["defaults"] as object),
      trust: { maintainers: ["1001", "1002", "1003"] },
    },
  });
  const repo = configFor(loaded, "octo-org/widgets");
  assert.ok(repo);

  it("leaves out a maintainer whose account another bot works from", () => {
    assert.deepEqual(trustedPeopleIds(loaded, repo), ["1001", "1003"]);
    const trusted = trustedPeople(loaded, repo);
    assert.equal(trusted({ id: "1001", login: "alice" }), true);
    assert.equal(trusted({ id: "1002", login: "bob" }), false);
    assert.equal(trusted({ id: "1003", login: "Old-Bot" }), false, "the login is a second net");
    assert.equal(trusted({ login: "alice" }), false);
  });

  it("gives that account no role either", () => {
    const { sources } = toAuthzOptions(loaded, repo).command;
    assert.deepEqual(sources.botLogins, ["hail-bot[bot]", "old-bot"]);
    const role = (id: string, login: string) => resolveRole({ id, login }, sources, NO_FACTS).role;
    assert.equal(role("1001", "alice"), "maintainer");
    assert.equal(role("1002", "bob"), "none");
    assert.equal(role("1003", "old-bot"), "none");
  });
});

describe("toTrustPolicy", () => {
  it("trusts authors by id and lists the bot accounts as self", () => {
    const policy = toTrustPolicy(config, widgets);
    assert.deepEqual(policy.trustedAuthors[0], { id: "1001", login: "alice" });
    assert.deepEqual(
      policy.selfAccounts.map((account) => account.id),
      ["4000", "4242"],
    );
    assert.equal(isTrustedAuthor({ id: "1002", login: "someone-else" }, policy), true);
    assert.equal(isTrustedAuthor({ id: "7", login: "alice" }, policy), false);
  });
});

describe("toSyncSettings", () => {
  it("asks for an up-to-date branch when sync or a fast-forward merge needs one", () => {
    const { sync, merge } = widgets;
    const needs = (required: boolean, strategy: typeof merge.strategy): boolean =>
      toSyncSettings({
        sync: { ...sync, require_up_to_date: required },
        merge: { ...merge, strategy },
      }).requireUpToDate;
    assert.equal(needs(false, "squash"), false);
    assert.equal(needs(true, "squash"), true);
    assert.equal(needs(false, "fast-forward"), true);
    const settings = toSyncSettings({
      merge,
      sync: { ...sync, policy: "require-human", max_attempts: 2, backoff: "5m" },
    });
    assert.equal(settings.policy, "require-human");
    assert.equal(settings.maxAttempts, 2);
    assert.equal(settings.backoffMs, 300_000);
  });
});

describe("toConsentPolicy, toChecksConfig and toMergeConfig", () => {
  const caps = (labels: boolean): ForgeCapabilities => ({ ...FULL_CAPABILITIES, labels });

  it("passes a configured consent mode on and settles auto against the forge", () => {
    assert.deepEqual(toConsentPolicy(widgets, caps(true)), { mode: "label", label: "hail" });
    assert.deepEqual(toConsentPolicy(gears, caps(true)), { mode: "reviewer" });
    const raw = minimal();
    const defaults = raw["defaults"] as Record<string, unknown>;
    const auto = configFor(
      parseConfig({
        ...raw,
        defaults: { ...defaults, consent: { mode: "auto", label: "hail-go" } },
      }),
      "octo-org/widgets",
    );
    assert.ok(auto);
    assert.deepEqual(toConsentPolicy(auto, caps(true)), { mode: "label", label: "hail-go" });
    assert.deepEqual(toConsentPolicy(auto, caps(false)), { mode: "reviewer" });
    const bare = { ...caps(false), reviewerRequest: false };
    const words = { on: "own:on", off: "own:off" };
    const own = { ...auto, consent: { ...auto.consent, ...words } };
    assert.deepEqual(toConsentPolicy(own, bare), { mode: "command", ...words });
  });

  it("maps checks strictly", () => {
    const checks = toChecksConfig(widgets);
    assert.deepEqual(checks.required, [
      { name: "build", sourceId: "app:4242" },
      { name: "test-*", sourceId: "app:4242" },
    ]);
    assert.deepEqual(checks.ignore, ["optional-*"]);
    assert.equal(checks.deadlineMs, 45 * 60_000);
    assert.equal(checks.allowNoChecks, false);
    assert.equal(checks.skippedPasses, false);
    assert.equal(checks.neutralPasses, false);
    assert.equal(checks.maxInfrastructureReruns, 2);
    assert.deepEqual(checks.flaky, ["test-browser"]);
    assert.equal(checks.onFailure, "fix");
    assert.equal(toChecksConfig(gadgets).allowNoChecks, true);
    const bound = parseConfig(
      minimal({
        repos: {
          "octo-org/widgets": {
            checks: { required: [{ name: "build", source: "app:4242" }, "lint"] },
          },
        },
      }),
    );
    const repo = configFor(bound, "octo-org/widgets");
    assert.ok(repo);
    assert.deepEqual(toChecksConfig(repo).required, [
      { name: "build", sourceId: "app:4242" },
      { name: "lint" },
    ]);
  });

  it("maps merge settings, with windows at the zone's offset on the day of the decision", () => {
    const winter = toMergeConfig(config, widgets, new Date("2027-01-15T12:00:00Z"));
    assert.equal(winter.mode, "direct");
    assert.equal(winter.strategy, "squash");
    assert.equal(winter.deleteBranch, true);
    assert.deepEqual(winter.protectedBranches, ["develop", "release/*"]);
    const listing = { ...widgets, merge: { ...widgets.merge, base_branches: ["next"] } };
    assert.deepEqual(toMergeConfig(config, listing, new Date(0)).baseBranches, ["next"]);
    assert.equal(winter.titleTemplate, "{title} (#{number})");
    assert.deepEqual(winter.sync, { policy: "merge-base", requireUpToDate: true });
    assert.deepEqual(winter.windows, [
      { days: [1, 2, 3, 4], start: "09:00", end: "16:30", utcOffsetMinutes: 60 },
    ]);
    assert.equal(winter.freezes[0]?.label, "Year-end freeze");
    assert.equal(winter.externalReviewRequired, true, "widgets has a reviewer chain");
    assert.equal(winter.externalWaitMs, 2 * 30 * 60_000, "silence times summons");
    assert.equal(winter.checksWaitMs, 45 * 60_000);
    const none = toMergeConfig(config, gears, new Date(0));
    assert.equal(none.externalReviewRequired, false, "gears overrides the chain to empty");
    assert.equal(winter.freezes[0]?.from.toISOString(), "2027-12-23T23:00:00.000Z");
    const summer = toMergeConfig(config, widgets, new Date("2027-07-15T12:00:00Z"));
    assert.equal(summer.windows[0]?.utcOffsetMinutes, 120);
    const manual = toMergeConfig(config, gadgets, new Date("2027-01-15T12:00:00Z"));
    assert.deepEqual([manual.mode, manual.deleteBranch], ["manual", false]);
    assert.equal(manual.retryTag, gadgets.commands.retry);
    assert.equal(utcOffsetMinutes("UTC", new Date(0)), 0);
    assert.equal(utcOffsetMinutes("America/St_Johns", new Date("2027-01-15T12:00:00Z")), -210);
  });

  it("translates commit placeholders and refuses one the merge module cannot fill", () => {
    const withTitle = (title_template: string): RepoConfig => ({
      ...widgets,
      merge: { ...widgets.merge, title_template },
    });
    const at = new Date(0);
    assert.equal(
      toMergeConfig(config, withTitle("{repo}@{head_sha}"), at).titleTemplate,
      "octo-org/widgets@{head}",
    );
    assert.throws(() => toMergeConfig(config, withTitle("{title} by {author}"), at), /\{author\}/u);
  });
});

describe("toBudgetRules and toExhaustionConfig", () => {
  it("maps limits with ids, windows, seconds for wall clock and soft ratios", () => {
    const rules = toBudgetRules(config);
    assert.deepEqual(
      rules.map((rule) => rule.id),
      ["limit-1", "limit-2", "limit-3", "limit-4", "limit-5"],
    );
    assert.deepEqual(rules[0], {
      id: "limit-1",
      scope: "thread",
      window: { kind: "per_pr" },
      unit: "tokens",
      limit: 3_000_000,
      softRatio: 0.8,
    });
    assert.deepEqual([rules[2]?.unit, rules[2]?.limit], ["wall_clock", 45 * 60]);
    assert.equal(rules[3]?.scopeId, "beta");
    assert.equal(rules[4]?.softRatio, 0.6);
  });

  it("maps every policy and never lets a signed-out runner wait for a reset", () => {
    const exhaustion = toExhaustionConfig(config);
    assert.deepEqual(exhaustion.policies?.["provider.usage-exhausted"], [
      { do: "failover" },
      { do: "pause", until: { kind: "reset" } },
    ]);
    assert.deepEqual(exhaustion.policies?.["budget.runner"], [
      { do: "failover", runners: ["local"] },
      { do: "pause", until: { kind: "reset" } },
    ]);
    assert.deepEqual(exhaustion.policies?.["budget.thread"], [{ do: "stop" }]);
    assert.deepEqual(exhaustion.policies?.["budget.global"], [
      { do: "pause", until: { kind: "manual" } },
    ]);
    assert.equal(exhaustion.policies?.["provider.auth"], undefined);
    assert.deepEqual(exhaustion.probe, { baseSeconds: 900, maxSeconds: 21_600 });
    assert.equal(exhaustion.webhook, false);
  });
});

describe("host mappers", () => {
  it("maps the janitor policy, retention and retry settings", () => {
    // Set here and not in the example: nothing calls these two mappers yet, so an example that sets them draws a warning.
    const set = parseConfig(
      minimal({
        workspace: { max_disk: "40GB", min_free_disk: "5GB", cache: { max_size: "10GB" } },
        cleanup: {
          orphan_grace: "30m",
          transcripts: { max_age: "7d", max_total_size: "2GB" },
        },
        retention: { deliveries: "7d", jobs: "30d" },
      }),
    );
    const janitor = toJanitorPolicy(set);
    assert.equal(janitor.orphanGraceMs, 30 * 60_000);
    assert.equal(janitor.runLostAfterMs, parseDuration(set.jobs.lease));
    assert.equal(janitor.transcripts.maxAgeMs, 7 * 86_400_000);
    assert.equal(janitor.transcripts.maxTotalBytes, 2 * 1024 ** 3);
    assert.equal(janitor.cache.maxTotalBytes, 10 * 1024 ** 3);
    assert.deepEqual(janitor.disk, { maxBytes: 40 * 1024 ** 3, minFreeBytes: 5 * 1024 ** 3 });
    const retention = toRetentionDays(set);
    assert.deepEqual([retention.delivery, retention.job, retention.effect], [7, 30, 90]);
    assert.deepEqual([retention.shadowCommit, retention.shadowPatch], [7, 14]);
    assert.deepEqual([retention.audit, retention.usage, retention.preservedWork], [365, 400, 30]);
    assert.equal(retention.closedPullRequest, 180);
    const retry = toRetryPolicy(config);
    assert.deepEqual(
      [
        retry.maxAttempts,
        retry.backoffStepSeconds,
        retry.backoffCapSeconds,
        retry.maxNotNowRequeues,
      ],
      [6, 45, 300, 200],
    );
    // One limit, not two: the queue stops a job where the retry policy does.
    assert.deepEqual(toQueueLimits(config), { maxAttempts: 6, maxRequeues: 200 });
    assert.equal(DEFAULT_MAX_REQUEUES, 200);
  });

  it("maps the claim limits, naming repositories as thread keys do", () => {
    const limits = toClaimLimits(config);
    assert.equal(limits.heavyTotal, 6);
    assert.deepEqual(limits.perRepo["octo-org/widgets"], { heavy: 3, sync: 1 });
    for (const [slug, repo] of Object.entries(config.repos)) {
      const thread = formatThreadKey(
        slug.toLowerCase(),
        1,
        repo.forge === config.default_forge ? undefined : repo.forge,
      );
      assert.ok(thread.replace("#1", "") in limits.perRepo, slug);
    }
  });

  it("gives short jobs their own slots beside the agent slots, and maps the memory minimum", () => {
    assert.deepEqual(toWorkerCaps(config), { total: 3 + 4, long: 3 });
    assert.deepEqual(toMemoryGate(config), { minAvailableBytes: 2 * 1024 ** 3 });
  });

  it("maps declared secrets and policy plugins without any value", () => {
    const declared = toSecretDeclarations(config);
    assert.deepEqual(
      declared.map((entry) => [entry.name, entry.scheme]),
      [
        ["app_key", "file"],
        ["webhook_secret", "env"],
        ["operator_token", "env"],
        ["internal_token", "exec"],
      ],
    );
    assert.equal(declared[2]?.ttlMs, 600_000);
    assert.deepEqual(toPolicyPlugins(config, "/etc/hail"), {
      entries: ["./policy/docs-single-round.mjs"],
      baseDir: "/etc/hail",
    });
  });
});
