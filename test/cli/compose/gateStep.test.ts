import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { trustOfBody } from "../../../src/cli/compose/bodyTrust.js";
import {
  asksForApproval,
  bodyTrustOf,
  checksInputOf,
  composeGateStep,
  GatePartUnavailableError,
  uncomposedConditions,
} from "../../../src/cli/compose/gateStep.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { HailConfig, RepoConfig } from "../../../src/config/types.js";
import type { Db } from "../../../src/core/db.js";
import type {
  Actor,
  CheckRun,
  EditHistory,
  ForgeRegistry,
  PullRequests,
} from "../../../src/forge/types.js";
import { FIX_AUTHOR_EFFECT } from "../../../src/pipeline/handlers/fixAuthor.js";
import type { RuleCommit } from "../../../src/policy/index.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryEffectLedger } from "../../fakes/handlerStores.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";
import { capabilities, pull } from "../../pipeline/consent/support.js";
import { passingInputs } from "../../pipeline/gate/fixtures.js";
import { snapshot } from "../../policy/fixtures.js";

const SLUG = "octo-org/widgets";
const REPO = { forgeId: "main", slug: SLUG };
const HEAD = "a".repeat(40);
const ALICE = { id: "1001", login: "alice" };
const MALLORY = { id: "1666", login: "mallory" };

const configured = (repo: Raw = {}, patch: Raw = {}): HailConfig =>
  parseConfig(minimal({ repos: { [SLUG]: repo }, ...patch }));
function repoOf(config: HailConfig): RepoConfig {
  const repo = configFor(config, SLUG);
  assert.ok(repo);
  return repo;
}
/** The composed ports over a host that has only capabilities and a database nobody may use. */
function step(
  config: HailConfig,
  prs: Partial<PullRequests> = {},
  effects = new MemoryEffectLedger(),
  editHistory?: Partial<EditHistory>,
) {
  const forges = {
    defaultForgeId: "main",
    get: () => ({ capabilities: capabilities(), prs, editHistory }),
  } as unknown as ForgeRegistry;
  const outcome = { head: HEAD, outcome: "blocked" } as const;
  const both = () => Promise.resolve({ secrets: outcome, vulnerabilities: outcome });
  const scans = { scans: both, runScans: both };
  const runtimeConfig = { get: () => Promise.reject(new Error("no test here asks for it")) };
  const registry = { spans: () => [] };
  return composeGateStep({
    ...{ config, forges, db: {} as Db, clock: new FakeClock(), log: new MemoryLogger() },
    ...{ scans, runtimeConfig, registry, effects, reviewerTemplate: "PROMPT" },
    mergeLine: new MemoryMergeLine(new FakeClock()),
  });
}

describe("asksForApproval", () => {
  it("is true for everything that can ask for a human approval, and only then", () => {
    const asks = (repo: Raw = {}, patch: Raw = {}) => {
      const config = configured(repo, patch);
      const answer = asksForApproval(config, repoOf(config));
      assert.equal(step(config).facts.asksForApproval?.(REPO), answer);
      return answer;
    };
    const risky = (action: string) => ({
      security: { risky_changes: [{ id: "ci", paths: [".github/**"], action }] },
    });
    assert.equal(asks(), false);
    assert.equal(asks({ rules: { "linked-issue": "required", "human-approvals": "off" } }), false);
    assert.equal(asks(risky("finding")), false);
    assert.equal(asks({ rules: { "human-approvals": "required" } }), true);
    assert.equal(asks({ rules: { "dependency-added-needs-approval": "advisory" } }), true);
    assert.equal(asks({ approval: { human_approvals: 1 } }), true);
    assert.equal(asks(risky("require-approval")), true);
    assert.equal(asks({}, { policy: { plugins: ["./policy.js"] } }), true);
  });
});

describe("uncomposedConditions", () => {
  it("names an unreadable input that must refuse at once, which Hail waits for instead", () => {
    const missing = (action: string) => {
      const config = configured({ gate: { on_unreadable: { "checks-green": action } } });
      return uncomposedConditions(config, repoOf(config));
    };
    assert.deepEqual(missing("refuse"), ["gate.on_unreadable"]);
    assert.deepEqual(missing("wait"), [], "that is what Hail does");
  });

  it("names every configured condition nobody evaluates, and nothing by default", () => {
    assert.deepEqual(uncomposedConditions(configured(), repoOf(configured())), []);
    const config = configured(
      {
        rules: { "linked-issue": "required", "commit-signoff": "required" },
        approval: { human_approvals: 1 },
        security: {
          risky_changes: [{ id: "ci", paths: [".github/**"], action: "require-approval" }],
        },
      },
      { policy: { plugins: ["./policy.js"] } },
    );
    assert.deepEqual(uncomposedConditions(config, repoOf(config)), ["policy.plugins"]);
    const main = { ...config.forges["main"], kind: "gitlab" } as HailConfig["forges"][string];
    assert.deepEqual(uncomposedConditions({ ...config, forges: { main } }, repoOf(config)), [
      "policy.plugins",
      "rules.commit-signoff",
    ]);
  });
});

describe("checksInputOf", () => {
  const run = (patch: Partial<CheckRun> = {}): CheckRun => ({
    name: "build",
    status: "completed",
    conclusion: "success",
    headSha: HEAD,
    sourceId: "15368",
    ...patch,
  });
  const verdict = (repo: Raw, runs: Parameters<typeof checksInputOf>[2]) =>
    checksInputOf(repoOf(configured(repo)), pull(), runs);
  const bound = { checks: { required: [{ name: "build", source: "15368" }] } };

  it("says when a required check waits for a person, and nothing about one that is not required", () => {
    const at = { headSha: HEAD, sourceId: "15368" };
    const held = { ...at, name: "build", status: "queued", awaitsPerson: true } as const;
    const answer = verdict(bound, { ok: true, value: [held] });
    assert.deepEqual([answer.verdict, answer.awaitsPerson], ["pending", true]);
    const other = verdict(bound, { ok: true, value: [run(), { ...held, name: "deploy" }] });
    assert.deepEqual([other.verdict, other.awaitsPerson], ["green", undefined]);
  });

  it("says what the required checks really said, whatever the settings let pass", () => {
    const at = { headSha: HEAD, sourceId: "15368", status: "completed" } as const;
    const said = (conclusion: "success" | "skipped" | "neutral", queue_only: string[]) =>
      verdict(
        { checks: { ...bound.checks, skipped_passes: true, queue_only } },
        { ok: true, value: [{ ...at, name: "build", conclusion }] },
      );
    assert.equal(said("success", []).results, "success");
    assert.deepEqual(
      [said("skipped", []).verdict, said("skipped", []).results],
      ["green", "other"],
    );
    assert.equal(said("skipped", ["build"]).results, "success-or-queue");
    assert.equal(said("neutral", ["build"]).results, "other");
    const none = verdict({ checks: { allow_no_checks: true } }, { ok: true, value: [run()] });
    assert.deepEqual([none.verdict, none.results], ["green", "none"]);
  });

  it("is green only for a passing result at this head from the bound producer", () => {
    assert.equal(verdict(bound, { ok: true, value: [run()] }).verdict, "green");
    const other = verdict(bound, { ok: true, value: [run({ sourceId: "999" })] });
    assert.equal(other.verdict, "pending", "the bound producer has not reported");
    const old = verdict(bound, { ok: true, value: [run({ headSha: "b".repeat(40) })] });
    assert.notEqual(old.verdict, "green");
  });

  it("is never green without a configured check or on a failed read", () => {
    assert.equal(verdict({}, { ok: true, value: [run()] }).verdict, "missing");
    const failed = verdict({ checks: { allow_no_checks: true } }, { ok: false, why: "unreadable" });
    assert.equal(failed.verdict, "unreadable");
  });

  it("names who reported a check that is bound to nobody, at this head only", () => {
    const named = { checks: { required: ["build", "deploy"] } };
    const runs = [
      run({ sourceId: "user:77" }),
      run({ sourceId: "app:4242" }),
      run({ sourceId: "app:4242", conclusion: "failure" }),
      run({ sourceId: "app:9", headSha: "b".repeat(40) }),
      { name: "build", status: "completed", conclusion: "success", headSha: HEAD } as const,
    ];
    const read = verdict(named, { ok: true, value: runs });
    assert.deepEqual([read.verdict, read.reason], ["missing", "required-unbound"]);
    assert.deepEqual(read.unbound, [
      { name: "build", reportedBy: ["app:4242", "user:77"] },
      { name: "deploy", reportedBy: [] },
    ]);
    assert.equal(verdict(bound, { ok: true, value: runs }).unbound, undefined);
  });

  it("adds a check the forge says its branch protection requires", () => {
    const red = run({ name: "audit", conclusion: "failure", required: true });
    assert.equal(verdict(bound, { ok: true, value: [run(), red] }).verdict, "red");
    const own = { checks: { ...bound.checks, use_branch_protection: false } };
    assert.equal(verdict(own, { ok: true, value: [run(), red] }).verdict, "green");
  });
});

describe("bodyTrustOf", () => {
  const trust = (patch: Parameters<typeof pull>[0], commands: object = {}) => {
    const config = configured({ commands: { hold: "bot-hold", ...commands } });
    return bodyTrustOf(config, repoOf(config), pull({ author: ALICE, ...patch }));
  };

  it("counts the default hold word beside a renamed one, unless it is switched off", () => {
    const body = "bot-hold ours\nbot:hold-merge theirs";
    assert.deepEqual(trust({ body }).holds, ["ours", "theirs"]);
    assert.deepEqual(trust({ body }, { default_hold_words: false }).holds, ["ours"]);
  });

  it("trusts a body by the id of its last editor, and never without an edit history", () => {
    const body = "Spec: keep it small";
    assert.deepEqual(trust({ body, bodyLastEditor: null }).specLines, ["keep it small"]);
    assert.equal(trust({ body, bodyLastEditor: MALLORY }).trusted, false);
    assert.equal(trust({ body }).trusted, false);
  });

  it("trusts no description with `body_trust: none`, and still counts its holds", () => {
    const body = 'Spec: keep it small\n<!-- bot-hold "release freeze" -->';
    const config = configured({ commands: { hold: "bot-hold" }, trust: { body_trust: "none" } });
    const read = pull({ author: ALICE, body, bodyLastEditor: null });
    const found = bodyTrustOf(config, repoOf(config), read);
    assert.deepEqual([found.trusted, found.specLines], [false, []]);
    assert.deepEqual(found.holds, ["release freeze"]);
    const before = { trusted: true, specLines: ["old"], holds: ["earlier"] };
    const hail = { id: "4000", login: "hail-bot[bot]" };
    for (const editor of [null, hail]) {
      const edited = pull({ author: ALICE, body: "", bodyLastEditor: editor });
      const later = trustOfBody(config, repoOf(config), edited, before);
      assert.deepEqual([later.trusted, later.specLines], [false, []]);
      assert.deepEqual(later.holds, ["earlier"], "nobody lifts a hold by editing the text");
    }
  });

  it("counts a hold written by anyone", () => {
    const body = '<!-- bot-hold "release freeze" -->';
    assert.deepEqual(trust({ body, bodyLastEditor: MALLORY }).holds, ["release freeze"]);
  });
});

describe("composeGateStep", () => {
  it("has a gate for a listed repository and refuses any other", () => {
    const { gateFor, facts } = step(configured());
    const rules = { head: "", files: null, commits: null, waivers: null } as never;
    assert.equal(gateFor(REPO, rules)?.capabilities.autoMerge, false);
    assert.deepEqual(facts.trustedIds(REPO), ["1001"]);
    const unlisted = { forgeId: "main", slug: "octo-org/other" };
    assert.throws(() => gateFor(unlisted, rules), GatePartUnavailableError);
    assert.throws(() => gateFor({ ...REPO, forgeId: "other" }, rules), GatePartUnavailableError);
  });

  it("lets those that share a file take turns, for an hour, unless the repository says otherwise", () => {
    const orderOf = (queue?: Raw) => {
      const { gateFor, mergeLine } = step(configured(queue === undefined ? {} : { queue }));
      assert.ok(mergeLine !== undefined);
      const order = gateFor(REPO, { head: "", files: null, commits: null } as never)?.order;
      const ignored = ["CHANGELOG.md", "docs/CHANGELOG.md", "a.ts"].map((path) =>
        order?.ignores(path),
      );
      return [order?.order, order?.maxWaitMs, ignored];
    };
    assert.deepEqual(orderOf(), ["overlap", 3_600_000, [false, false, false]]);
    const own = { conflict_order: "serial", conflict_wait: "20m" };
    assert.deepEqual(orderOf({ ...own, conflict_ignore: ["CHANGELOG.md"] }), [
      ...["serial", 1_200_000],
      [true, true, false],
    ]);
  });

  it("takes no turn shorter than a minute, and says how to switch the order off", () => {
    const waits = (conflict_wait: string) => () => configured({ queue: { conflict_wait } });
    for (const short of ["1ms", "59s", "59999ms"]) {
      assert.throws(waits(short), /conflict_wait.*at least 1m.*conflict_order: off/su, short);
    }
    assert.throws(waits("0s"), /conflict_wait/u);
    for (const enough of ["60s", "1m"]) assert.doesNotThrow(waits(enough));
  });

  it("puts the optional rules and the required approvals in the gate, after what is always on", () => {
    const { gateFor, facts } = step(
      configured({ rules: { "linked-issue": "required" }, approval: { human_approvals: 1 } }),
    );
    const unread = { ok: false, why: "unreadable" } as const;
    const rules = { head: HEAD, files: unread, commits: unread, waivers: unread };
    const setup = gateFor(REPO, rules);
    const result = setup?.gate.evaluate(snapshot(), passingInputs());
    assert.ok(result?.kind === "blocked");
    const reasons = result.blockers.map(({ reason }) => reason);
    assert.deepEqual(reasons.slice(-2), ["rule-linked-issue", "rule-human-approvals"]);
    assert.ok(!reasons.includes("condition-not-composed"));
    assert.equal(facts.rulesRead?.(REPO, "files"), false);
    assert.equal(facts.rulesRead?.(REPO, "commits"), false);
  });

  it("gives the rules the commits, with Hail's own ones known by its record of the push", async () => {
    const pull = new FakeCodeHost({ forgeId: "main" }).addPr({ slug: SLUG });
    const [first, second] = ["1".repeat(40), "2".repeat(40)];
    const commits = [
      {
        sha: first,
        message: "Add a widget",
        parents: ["0".repeat(40)],
        accountIds: [],
        emails: ["a"],
      },
      { sha: second, message: "Fix the widget", parents: [first], accountIds: [], emails: [] },
    ];
    const effects = new MemoryEffectLedger();
    const { facts } = step(configured(), { commits: () => Promise.resolve(commits) }, effects);
    const own = async () =>
      (await facts.ruleCommits?.(pull, "thread"))?.map((one) => (one as RuleCommit).own);
    assert.deepEqual(await own(), [false, false]);
    const [one] = (await facts.ruleCommits?.(pull, "thread")) as readonly RuleCommit[];
    assert.deepEqual(one?.emails, ["a"], "the rule compares them");
    await effects.record("thread", FIX_AUTHOR_EFFECT, second, { startHead: first });
    assert.deepEqual(await own(), [false, true]);
    const without = step(configured()).facts.ruleCommits?.(pull, "thread");
    await assert.rejects(without ?? Promise.resolve(), GatePartUnavailableError);
  });

  it("tells the gate which accounts are bots: Hail's own and the listed ones", () => {
    const base = configured();
    const main = { ...base.forges["main"], bot_login: "hail-bot" } as HailConfig["forges"][string];
    const foreign_bots = ["9100", { id: "9200", login: "helper" }];
    const { facts } = step({ ...base, forges: { main: { ...main, foreign_bots } } });
    assert.deepEqual(facts.bots(REPO), {
      ids: ["4000", "9100", "9200"],
      logins: ["hail-bot", "helper"],
    });
    assert.deepEqual(facts.bots({ ...REPO, forgeId: "other" }), { ids: [], logins: [] });
  });

  it("tells the gate which branches the operator listed, and none unless configured", () => {
    const listed = configured({ merge: { base_branches: ["release/1.x"] } });
    assert.deepEqual(step(listed).facts.baseBranches(REPO), ["release/1.x"]);
    assert.deepEqual(step(configured()).facts.baseBranches(REPO), []);
  });

  it("answers the configured external reviewers, and null when none is configured", () => {
    assert.equal(step(configured()).externalReview(REPO), null);
    const config = configured(
      { external_review: { reviewers: ["second"] } },
      { reviewers: { second: { type: "native-review", accounts: ["101"] } } },
    );
    assert.deepEqual(step(config).externalReview(REPO)?.chain.reviewers, ["second"]);
    assert.throws(
      () => step(config).externalReview({ ...REPO, slug: "octo-org/other" }),
      GatePartUnavailableError,
    );
  });

  it("trusts a title by its last editor, and never when nobody can say who that was", async () => {
    const config = configured();
    const of = (title: Actor | null) =>
      step(config, {}, undefined, {
        lastEditors: () => Promise.resolve({ body: ALICE, title }),
      }).facts.titleTrusted?.(pull());
    assert.equal(await of(ALICE), true);
    for (const editor of [MALLORY, { login: "alice" }, null]) assert.equal(await of(editor), false);
    assert.equal(await step(config).facts.titleTrusted?.(pull()), false);
  });

  it("answers the scans from the composed source", async () => {
    const { facts } = step(configured());
    const composed = { head: HEAD, outcome: "blocked" };
    const job = {
      threadKey: "octo-org/widgets#7",
      jobId: "1",
      signal: new AbortController().signal,
    };
    for (const answer of [await facts.scans(pull()), await facts.runScans(pull(), job)]) {
      assert.deepEqual(answer, { secrets: composed, vulnerabilities: composed });
    }
  });
});
