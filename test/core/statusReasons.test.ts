import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { explainReason } from "../../src/core/statusReasons.js";
import { LIMIT_BOUNDS } from "../../src/util/limitBounds.js";
import { reasonCodesIn } from "./support/reasonCodes.js";

/** Files whose reasons go to a log, an audit row or a caller, never into a job, a wait, an effect or a decision. */
const NOT_STORED = [
  /^pipeline\/(aiSkip|contextBudget|trust|budgetLedger|protocol\/claims|poll\/\w+|handlers\/(checkLogs|fixAfter|queueEviction))\.ts$/u,
  /^pipeline\/types\/snapshot\.ts$/u,
  /^core\/(janitor\w*|artifacts|selfEvents|ownership|memoryGate|tick|workerLoop)\.ts$/u,
  /^authz\/\w+\.ts$/u,
  /^security\/(vuln\/\w+|fromConfig|allowList)\.ts$/u,
  /^cli\/compose\/(claimTests|headScans)\.ts$/u,
];

/** Names of conditions, which the reader of the syntax tree takes for reasons. */
const CONDITIONS =
  "consent external-review host-rules human-review mergeable open review-policy threads-resolved trusted-author".split(
    " ",
  );

/** Why a branch stays after the merge, whose repository it is, and why a check or a metric was not sent: log events only. */
const LOGGED =
  "branch-moved dependents-unreadable ends-before-a-scrape forbidden fork-branch has-dependent-pull-requests has-other-pull-requests is-base-branch is-default-branch not-listed not-merged not-supported protected-branch safe".split(
    " ",
  );

/** Reasons that reach their place through a variable, so the syntax tree does not show them. */
const THROUGH_VARIABLES =
  "account-busy external-declined external-unreadable hold-unreadable not-measured-yet posted shadow shadowed merge-armed merge-enqueued rate-limited-too-long".split(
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
      .filter((code) => ![...CONDITIONS, ...LOGGED].includes(code));
    assert.ok(stored.length > 200, "the reader of the syntax tree found the codes");
    const without = [...stored, ...THROUGH_VARIABLES].filter((code) => !explainReason(code).known);
    assert.deepEqual(without, [], "add a sentence to src/core/statusReasons.ts for each");
  });

  it("knows every way in which a code is composed", () => {
    const shapes = composed
      .filter((line) => !NOT_STORED.some((no) => no.test(line.split(": ")[0] ?? "")))
      .map((line) => line.split(": ")[1] ?? "");
    const handled = [
      ...["**", "*-expired", "*-rate-limited", "*-stale", "*-too-long", "*-transient"],
      ...["*-unreadable", "drift-*", "external-*", "external-agent-*", "kill-switch-*", "limit-*"],
      ...["merge-*", "no-progress-*", "no-worker-for-*"],
    ];
    assert.ok(shapes.length > 5, "the reader of the syntax tree found the shapes");
    assert.deepEqual(
      [...new Set(shapes)].filter((shape) => !handled.includes(shape)),
      [],
    );
    const samples =
      "external-pending-expired secrets-pending secrets-failed vulnerabilities-unreadable consent-rate-limited kill-switch-transient limit-fix-rounds no-progress-oscillation budget-per-pr-tokens provider-auth no-worker-for-fixer drift-leave external-agent-declined secrets-failed-again vulnerabilities-pending-expired-again";
    for (const code of samples.split(" ")) assert.ok(explainReason(code).known, code);
    assert.equal(
      explainReason("external-pending-expired").sentence,
      "Hail stopped waiting for this: Hail waits for the external review of this commit.",
    );
  });

  it("says in words which limit was reached", () => {
    const limits = Object.keys(LIMIT_BOUNDS)
      .filter((key) => !/^(no_progress|park_timeout|command)/u.test(key))
      .map(
        (key) => `limit-${key.replace(/^(fix\.max_growth)\..*$/u, "$1").replace(/[._]/gu, "-")}`,
      );
    const general = limits.filter((code) =>
      explainReason(code).sentence.includes("limit of Hail:"),
    );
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
