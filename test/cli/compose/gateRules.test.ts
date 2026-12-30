import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composedRules, gateRules, rulesRead } from "../../../src/cli/compose/gateRules.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { RepoConfig } from "../../../src/config/types.js";
import { evaluateGate } from "../../../src/pipeline/gate/evaluate.js";
import { gateBlockedNotice } from "../../../src/pipeline/notices.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { PrSnapshot, Readable } from "../../../src/pipeline/types.js";
import type { RuleCommit } from "../../../src/policy/index.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { context } from "../../pipeline/gate/fixtures.js";
import { approvalBy, files, HEAD, rolesOf, snapshot } from "../../policy/fixtures.js";

const SLUG = "octo-org/widgets";
const BOTS = { ids: ["u-helper"], logins: [] };

function repo(settings: Raw): RepoConfig {
  const found = configFor(parseConfig(minimal({ repos: { [SLUG]: settings } })), SLUG);
  assert.ok(found);
  return found;
}

/** The rules of a repository on the facts of one decision, as the gate handler gets them. */
function rulesOf(
  settings: Raw,
  paths: readonly string[] = ["src/widget.ts"],
  commits: Readable<readonly RuleCommit[]> = unreadable("unreadable", "not-wired"),
) {
  const waivers = unreadable("unreadable", "not-wired");
  const facts = { head: HEAD, files: readable(files(...paths)), commits, waivers };
  return gateRules(repo(settings), facts, BOTS);
}

/** The reasons that stand against a merge. */
function against(rules: ReturnType<typeof rulesOf>, snap: PrSnapshot = snapshot()): string[] {
  const result = evaluateGate(rules.required, snap, context());
  return result.kind === "pass" ? [] : result.blockers.map(({ reason }) => reason);
}

const approvedBy = (...logins: string[]): PrSnapshot =>
  snapshot({
    approval: readable({
      state: "approved",
      approvers: logins.map((login) => approvalBy(login, HEAD)),
    }),
    approverRoles: readable(rolesOf(logins)),
  });

describe("composedRules", () => {
  const count = (settings: Raw): unknown => composedRules(repo(settings))["human-approvals"];

  it("makes `approval.human_approvals` the rule with that count; the higher count holds", () => {
    const rule = (mode: string, own: number): Raw => ({
      rules: { "human-approvals": { mode, count: own } },
    });
    const required = (value: number) => ({ mode: "required", count: value });
    assert.equal(count({}), undefined);
    assert.deepEqual(count({ approval: { human_approvals: 2 } }), required(2));
    const both = (own: Raw) => count({ approval: { human_approvals: 2 }, ...own });
    assert.deepEqual(both(rule("required", 1)), required(2));
    assert.deepEqual(both(rule("required", 3)), required(3));
    assert.deepEqual(both(rule("advisory", 3)), required(2), "an advisory rule asks for nothing");
    assert.deepEqual(both({ rules: { "human-approvals": "off" } }), required(2));
  });
});

describe("rulesRead", () => {
  it("is true only when a rule that is on needs the fact", () => {
    const reads = (settings: Raw) => [
      rulesRead(repo(settings), "files"),
      rulesRead(repo(settings), "approval"),
    ];
    assert.deepEqual(reads({}), [false, false]);
    assert.deepEqual(reads({ rules: { "linked-issue": "required" } }), [false, false]);
    assert.deepEqual(reads({ rules: { "tests-changed-with-source": "off" } }), [false, false]);
    assert.deepEqual(reads({ rules: { "lockfile-only-change": "advisory" } }), [true, false]);
    assert.deepEqual(reads({ approval: { human_approvals: 1 } }), [false, true]);
    const manifest = { rules: { "dependency-added-needs-approval": "required" } };
    assert.deepEqual(reads(manifest), [true, true]);
    const commits = (settings: Raw) => rulesRead(repo(settings), "commits");
    assert.equal(commits({ rules: { "commit-signoff": "advisory" } }), true);
    const risky = [{ id: "ci", paths: ["ci/**"], action: "require-approval" }];
    assert.equal(commits({ ...manifest, security: { risky_changes: risky } }), false);
  });
});

describe("gateRules", () => {
  it("holds the merge for a commit without a sign-off, and when the commits cannot be read", () => {
    const alice = ["alice", "users.example"].join("@");
    const signed = `Add\n\nSigned-off-by: Alice <${alice}>`;
    const of = (commits: Readable<readonly RuleCommit[]>) =>
      against(rulesOf({ rules: { "commit-signoff": "required" } }, [], commits));
    const commit = (message: string, own = false) => ({
      ...{ sha: HEAD, message, parents: 1, emails: [alice], own },
    });
    assert.deepEqual(of(readable([commit(signed), commit("Fix the widget", true)])), []);
    assert.deepEqual(of(readable([commit("Fix the widget")])), ["rule-commit-signoff"]);
    assert.equal(of(unreadable("unreadable", "truncated")).length, 1);
  });

  it("adds only the condition on Hail's own builds for a repository without rules", () => {
    const { required, advisories } = rulesOf({});
    assert.deepEqual(
      required.map(({ id }) => id),
      ["build-proof"],
    );
    assert.deepEqual(advisories(snapshot()), []);
  });

  it("holds the merge until enough people approved this commit, and counts no listed bot", () => {
    const rules = rulesOf({ approval: { human_approvals: 2 } });
    const missing = ["rule-human-approvals"];
    assert.deepEqual(against(rules), missing);
    assert.deepEqual(against(rules, approvedBy("mona")), missing);
    assert.deepEqual(against(rules, approvedBy("mona", "helper")), missing);
    assert.deepEqual(against(rules, approvedBy("mona", "bob")), []);
  });

  it("composes visual approval with the configured paths and asks for the head approval", () => {
    const rules = rulesOf(
      { rules: { "visual-approval": { mode: "required", paths: ["images/**"] } } },
      ["images/preview.png"],
    );
    assert.deepEqual(against(rules), ["rule-visual-approval"]);
    const passed = evaluateGate(rules.required, approvedBy("mona"), context());
    assert.equal(passed.kind, "pass");
  });

  it("reports an advisory rule in fixed wording, and never blocks on it", () => {
    const rules = rulesOf({ rules: { "tests-changed-with-source": "advisory" } });
    assert.deepEqual(against(rules), []);
    const [advisory, ...others] = rules.advisories(snapshot());
    assert.deepEqual(others, []);
    assert.equal(advisory?.reason, "rule-tests-changed-with-source");
    assert.equal(advisory.head, HEAD);
    assert.doesNotMatch(JSON.stringify(advisory), /widget\.ts/u, "a file name is not repeated");
  });

  it("a notice says what is missing, why, and who can help, and offers no waiver", () => {
    const rules = rulesOf({ approval: { human_approvals: 2 } });
    const late = context({
      waitingSince: { reason: "rule-human-approvals", since: new Date(-400 * 86_400_000) },
    });
    const result = evaluateGate(rules.required, approvedBy("mona"), late);
    assert.ok(result.kind === "blocked");
    const about = { threadKey: "octo-org/widgets#7", head: HEAD, retryTag: "bot:retry" };
    const notice = rules.notice(gateBlockedNotice(about, result.blockers));
    assert.equal(notice.reason, "rule-human-approvals-expired");
    assert.match(notice.why, /1 of 2 required approval/u);
    assert.match(notice.why, /This repository requires people who may approve merges/u);
    assert.match(notice.actions.join(" "), /Ask somebody other than the author/u);
    assert.doesNotMatch(JSON.stringify(notice), /waive/u);
  });
});
