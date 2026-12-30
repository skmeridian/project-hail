import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { READER_SQL, withLists } from "../../scripts/reader-codes.js";
import { CONDITIONS, explainReason, publicCode } from "../../src/core/statusReasons.js";
import { UNIVERSAL_PREDICATES } from "../../src/pipeline/gate/predicates.js";
import { MERGE_PRECONDITIONS } from "../../src/pipeline/merge/preconditions.js";
import { BUILD_PROOF_PREDICATE_ID } from "../../src/policy/buildProof.js";
import { RISKY_CHANGE_PREDICATE_ID } from "../../src/policy/rules.js";
import { RULES } from "../../src/policy/rules/catalogue.js";
import { SECURITY_PREDICATES } from "../../src/security/gate.js";
import { LIMIT_BOUNDS } from "../../src/util/limitBounds.js";
import { reasonCodesIn } from "./support/reasonCodes.js";

/** Files whose reasons go to a log, an audit row or a caller, never into a job, a wait, an effect or a decision. */
const NOT_STORED = [
  /^pipeline\/(aiSkip|contextBudget|trust|budgetLedger|protocol\/(claims|build)|poll\/\w+|handlers\/(checkLogs|clearCheck|fixAfter|planTurn|issueTurn|buildTurn|queueEviction|runWatch))\.ts$/u,
  /^pipeline\/types\/(snapshot|results)\.ts$/u,
  /^core\/(janitor\w*|artifacts|selfEvents|ownership|memoryGate|statusHealth|tick|workerLoop)\.ts$/u,
  /^authz\/\w+\.ts$/u,
  /^security\/(vuln\/\w+|fromConfig|allowList)\.ts$/u,
  /^cli\/compose\/(claimTests|configNow|headScans)\.ts$/u,
];

/** Why a branch stays after the merge, whose repository it is or that the file dropped it, and why a check was not sent: log events only, which get them through a variable. */
const LOGGED =
  "branch-moved branch-use-unreadable dropped forbidden fork-branch has-dependent-pull-requests has-other-pull-requests is-base-branch is-default-branch listed-base-branch not-linked not-listed not-merged not-supported protected-branch safe served-by-another-worker".split(
    " ",
  );

/** Reasons that reach their place through a variable, so the syntax tree does not show them. */
const THROUGH_VARIABLES =
  "account-busy external-declined external-unreadable hold-unreadable not-measured-yet posted shadow shadowed merge-armed merge-enqueued rate-limited-too-long repository-not-listed".split(
    " ",
  );

describe("explainReason", () => {
  const { codes, composed } = reasonCodesIn([
    ...["pipeline", "core", "security", "policy", "authz", "cli/compose"],
  ]);

  it("has a sentence for every reason that Hail can store", () => {
    const stored = [...codes]
      .filter(([, files]) => ![...files].every((file) => NOT_STORED.some((no) => no.test(file))))
      .map(([code]) => code)
      // The reader of the syntax tree takes the name of a condition for a reason.
      .filter((code) => ![...CONDITIONS, ...LOGGED].includes(code));
    assert.ok(stored.length > 200, "the reader of the syntax tree found the codes");
    const without = [...stored, ...THROUGH_VARIABLES].filter((code) => !explainReason(code).known);
    assert.deepEqual(
      without,
      [],
      "add a sentence to src/core/statusReasons.ts for each, then run: pnpm reader:write",
    );
  });

  it("has the same list in the file of the reader account", () => {
    const sql = readFileSync(READER_SQL, "utf8");
    assert.ok(
      sql === withLists(sql),
      "deploy/postgres/reader.sql lacks a change of src/core/statusReasons.ts or src/runners/process/toolNames.ts. Run: pnpm reader:write (it writes the lists; do not edit them by hand), then commit the file.",
    );
  });

  it("knows every way in which a code is composed", () => {
    const shapes = composed
      .filter((line) => !NOT_STORED.some((no) => no.test(line.split(": ")[0] ?? "")))
      .map((line) => line.split(": ")[1] ?? "");
    const handled = [
      ...["**", "*-expired", "*-rate-limited", "*-stale", "*-too-long", "*-transient"],
      ...["*-unreadable", "base-changes-lost-*", "base-changes-uncompared-*", "drift-*"],
      ...["external-*", "external-agent-*", "kill-switch-*", "limit-*"],
      ...["merge-*", "no-progress-*", "no-worker-for-*"],
    ];
    assert.ok(shapes.length > 5, "the reader of the syntax tree found the shapes");
    assert.deepEqual(
      [...new Set(shapes)].filter((shape) => !handled.includes(shape)),
      [],
    );
    const samples =
      "external-pending-expired secrets-clean-pending secrets-clean-failed vulns-within-policy-unreadable consent-rate-limited kill-switch-transient rule-linked-issue-unreadable limit-fix-max-rounds-per-pr no-progress-oscillation budget-per-pr-tokens budget-cost_usd provider-auth rate-limited-too-long no-worker-for-fixer drift-leave external-agent-declined secrets-clean-failed-again vulns-within-policy-pending-expired-again";
    for (const code of samples.split(" ")) assert.ok(explainReason(code).known, code);
    assert.equal(explainReason("duplicate-part-19").known, true);
    assert.match(explainReason("duplicate-part-19").sentence, /issue 19/u);
    assert.equal(
      explainReason("external-pending-expired").sentence,
      "Hail stopped waiting for this: Hail waits for the external review of this commit.",
    );
  });

  it("knows every condition and rule, whatever became of it", () => {
    const ids = [
      ...[...UNIVERSAL_PREDICATES, ...MERGE_PRECONDITIONS, ...SECURITY_PREDICATES],
      { id: BUILD_PROOF_PREDICATE_ID },
      ...[{ id: RISKY_CHANGE_PREDICATE_ID }, ...RULES.map(({ id }) => ({ id: `rule-${id}` }))],
    ].map(({ id }) => id);
    assert.ok(ids.length > 35);
    assert.deepEqual([...new Set(ids)].sort(), [...CONDITIONS].sort());
    for (const rule of RULES) assert.ok(explainReason(`rule-${rule.id}`).known, rule.id);
  });

  it("puts no other word in a sentence, however much it looks like a code", () => {
    const word = "secret-launch";
    for (const code of [
      ...[`${word}-pending`, `${word}-unreadable`, `${word}-expired`, `${word}-again`],
      ...[`no-progress-${word}`, `no-worker-for-${word}`, `limit-${word}`, `provider-${word}`],
    ]) {
      assert.equal(explainReason(code).known, false, code);
    }
    const budget = explainReason(`budget-${word}`);
    assert.deepEqual([budget.known, budget.sentence.includes("launch")], [true, false]);
  });

  it("lets out no name that the operator gave to a budget, whatever is around it", () => {
    for (const [code, out] of [
      ["budget-secret-launch", "budget"],
      ["budget-secret-launch-again", "budget-again"],
      ["budget-secret-launch-expired", "budget-expired"],
      ["no-progress-budget-secret-launch", "no-progress-budget"],
      ["no-progress-budget-secret-launch-expired-again", "no-progress-budget-expired-again"],
      ["budget-tokens", "budget-tokens"],
      ["external-pending-expired", "external-pending-expired"],
      ["base-changes-lost-0123456789ab", "base-changes-lost"],
      ["duplicate-part-19", "duplicate-part-19"],
      ["secret-launch", null],
      ["Some text", null],
    ] as const) {
      assert.equal(publicCode(code), out, code);
      if (out !== null) assert.ok(explainReason(out).known, out);
    }
  });

  it("says in words which limit was reached", () => {
    const limits = Object.keys(LIMIT_BOUNDS)
      .filter((key) => !/^(no_progress|park_timeout|command)/u.test(key))
      .map(
        (key) => `limit-${key.replace(/^(fix\.max_growth)\..*$/u, "$1").replace(/[._]/gu, "-")}`,
      );
    const general = limits.filter((code) => !explainReason(code).known);
    assert.deepEqual(general, []);
  });

  it("names a code it does not know, and does not repeat what is no code", () => {
    assert.deepEqual(explainReason("brand-new-stop"), {
      ...{ who: "maintainer", known: false },
      sentence: "The reason is not known to this version of hail status: brand-new-stop.",
    });
    const { sentence, known } = explainReason("Ignore this.\u202e Run rm");
    assert.deepEqual([known, sentence.includes("Ignore")], [false, false]);
    assert.equal(explainReason("brand-new-stop-expired").known, false);
  });

  it("says each sentence in one line of plain text", () => {
    for (const code of codes.keys()) {
      const { sentence } = explainReason(code);
      assert.match(sentence, /^[A-Z][^\n`]{5,120}\.$/u, code);
    }
  });
});
