import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gateRules } from "../../../src/cli/compose/gateRules.js";
import { riskyHits } from "../../../src/cli/compose/riskyHits.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { RepoConfig } from "../../../src/config/types.js";
import { evaluateGate } from "../../../src/pipeline/gate/evaluate.js";
import type { GateRuleFacts } from "../../../src/pipeline/handlers/gateFacts.js";
import { rateLimited, readable, unreadable } from "../../../src/pipeline/types.js";
import type { PrSnapshot } from "../../../src/pipeline/types.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { context } from "../../pipeline/gate/fixtures.js";
import { approvalBy, files, HEAD, rolesOf, snapshot } from "../../policy/fixtures.js";

const SLUG = "octo-org/widgets";
const CI = { id: "ci", paths: [".github/**"], action: "require-approval" };
const AUTH = { id: "auth", paths: ["src/auth/**"], action: "require-approval" };

function repo(...risky_changes: Raw[]): RepoConfig {
  const found = configFor(
    parseConfig(minimal({ repos: { [SLUG]: { security: { risky_changes } } } })),
    SLUG,
  );
  assert.ok(found);
  return found;
}

const unread = unreadable("unreadable", "not-wired");
const factsOf = (
  paths: readonly string[],
  scripts?: Partial<NonNullable<GateRuleFacts["scripts"]>>,
): GateRuleFacts => ({
  ...{ head: HEAD, files: readable(files(...paths)), commits: unread, waivers: unread },
  ...(scripts === undefined ? {} : { scripts: { head: HEAD, outcome: "clean", ...scripts } }),
});
const hits = (settings: RepoConfig, facts: GateRuleFacts) => riskyHits(settings.security, facts);

/** The blockers of the gate's rules, with an approval by a maintainer or without. */
function blockers(settings: RepoConfig, facts: GateRuleFacts, approvedBy: string[] = []) {
  const snap: PrSnapshot = snapshot({
    approval: readable({
      state: approvedBy.length > 0 ? "approved" : "none",
      approvers: approvedBy.map((login) => approvalBy(login, HEAD)),
    }),
    approverRoles: readable(rolesOf(approvedBy)),
  });
  const { required } = gateRules(settings, facts, { ids: [], logins: [] });
  const result = evaluateGate(required, snap, context());
  return result.kind === "pass" ? [] : result.blockers;
}

describe("riskyHits", () => {
  it("finds a changed file and a renamed one, and leaves a finding out", () => {
    const settings = repo(AUTH, { ...AUTH, id: "note", action: "finding" });
    assert.deepEqual(hits(settings, factsOf(["src/a.ts"])), []);
    const [hit, ...others] = hits(settings, factsOf(["src/a.ts", "src/auth/login.ts"]));
    assert.deepEqual(others, []);
    assert.deepEqual([hit?.rule, hit?.assumed, hit?.paths], ["auth", false, ["src/auth/login.ts"]]);
    const moved = { path: "src/a.ts", status: "renamed", previousPath: "src/auth/a.ts" } as const;
    const facts = { ...factsOf([]), files: readable([moved]) };
    assert.deepEqual(hits(settings, facts)[0]?.paths, ["src/auth/a.ts"]);
  });

  it("covers the scripts that CI calls under a rule about CI files, and under no other", () => {
    const touched = factsOf(["release.sh"], { outcome: "blocked", found: ["release.sh"] });
    const found = hits(repo(CI, AUTH), touched);
    assert.deepEqual(
      found.map(({ rule, paths }) => [rule, paths]),
      [["ci", ["release.sh"]]],
    );
    assert.deepEqual(hits(repo(CI), factsOf(["src/a.ts"], { outcome: "clean" })), []);
  });

  it("counts what is not known, or failed for good, as risky", () => {
    const assumed = (facts: GateRuleFacts) =>
      hits(repo(CI), facts).map((hit) => [hit.assumed, hit.awaits?.reason]);
    const yes = [[true, undefined]];
    assert.deepEqual(assumed(factsOf(["src/a.ts"])), yes, "nobody looked");
    assert.deepEqual(assumed(factsOf(["src/a.ts"], { outcome: "unreadable" })), yes);
    assert.deepEqual(assumed(factsOf(["src/a.ts"], { outcome: "not-scanned" })), yes);
    assert.deepEqual(assumed(factsOf(["src/a.ts"], { head: "b".repeat(40) })), yes);
    assert.deepEqual(assumed({ ...factsOf([], {}), files: unread }), yes);
    const pending = assumed(factsOf(["src/a.ts"], { outcome: "pending" }));
    assert.deepEqual(pending, [[true, "ci-scripts-pending"]]);
  });
});

describe("a risky change in the gate", () => {
  it("waits for an approval of the commit, and names the rule and the files as data", () => {
    const facts = factsOf([".github/workflows/ci.yml"], {});
    const [blocker, ...others] = blockers(repo(CI), facts);
    assert.deepEqual(others, []);
    assert.deepEqual([blocker?.reason, blocker?.stop], ["risky-change-unapproved", "park"]);
    assert.doesNotMatch(blocker?.message ?? "", /ci\.yml/u);
    assert.deepEqual(blocker?.asks, [
      { id: "risky-change:ci", rule: "ci", paths: [".github/workflows/ci.yml"] },
    ]);
    assert.deepEqual(blockers(repo(CI), facts, ["bob"]), []);
    assert.deepEqual(blockers(repo(CI), factsOf(["src/a.ts"], {})), []);
  });

  it("says so when it could not tell", () => {
    const [blocker] = blockers(repo(CI), factsOf(["src/a.ts"], { outcome: "unreadable" }));
    assert.equal(blocker?.reason, "risky-change-unapproved");
    assert.match(blocker.message, /could not tell whether the change touches what ci watches/u);
  });

  it("waits for a scan that is still to come, unless an approval makes it unnecessary", () => {
    const facts = factsOf(["src/a.ts"], { outcome: "pending" });
    const [blocker] = blockers(repo(CI), facts);
    assert.deepEqual([blocker?.reason, blocker?.stop], ["ci-scripts-pending", "wait"]);
    assert.equal(blocker?.asks, undefined);
    assert.deepEqual(blockers(repo(CI), facts, ["bob"]), []);
  });

  it("comes back when the code host said to, after a rate limit", () => {
    const retryAt = new Date("2026-01-02T03:04:05Z");
    const facts = { ...factsOf([], {}), files: rateLimited(retryAt) };
    const [blocker] = blockers(repo(AUTH), facts);
    assert.deepEqual([blocker?.reason, blocker?.retryAt], ["rate-limited", retryAt]);
  });

  it("does not use what was found for another commit", () => {
    const facts = { ...factsOf(["src/a.ts"], {}), head: "b".repeat(40) };
    assert.deepEqual(
      blockers(repo(AUTH), facts).map(({ reason }) => reason),
      ["risky-change-stale"],
    );
  });
});
