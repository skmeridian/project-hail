import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ConsentGrant, ConsentPolicy } from "../../../src/forge/types.js";
import { consentFactsFrom, evaluateConsent } from "../../../src/pipeline/consent/index.js";
import { toConsentState, toReadableConsent } from "../../../src/pipeline/consent/index.js";
import type { CommandConsentRecord } from "../../../src/pipeline/consent/index.js";
import { compileBranchPattern } from "../../../src/pipeline/consent/index.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { Readable } from "../../../src/pipeline/types.js";
import { BOT, THREAD, ctx, grantBy, pull } from "./support.js";

const label: ConsentPolicy = { mode: "label", label: "bot" };
const reviewer: ConsentPolicy = { mode: "reviewer" };
const command: ConsentPolicy = { mode: "command", on: "bot:on", off: "bot:off" };
const branch: ConsentPolicy = { mode: "branch", pattern: "hail/*" };

const record = (patch: Partial<CommandConsentRecord> = {}): CommandConsentRecord => ({
  threadKey: THREAD,
  state: "on",
  by: "bob",
  commentId: "c1",
  at: "2026-01-01T00:00:00Z",
  ...patch,
});

describe("evaluateConsent", () => {
  const byAlice = readable<ConsentGrant | null>(grantBy("alice"));
  const decideLabel = (labels: string[], grant?: Readable<ConsentGrant | null>) =>
    evaluateConsent(label, consentFactsFrom(readable(pull({ labels })), undefined, grant), ctx);

  it("label: grants only when the exact label is present", () => {
    assert.deepEqual(decideLabel(["bot"], byAlice), {
      mode: "label",
      granted: true,
      authorTrusted: true,
      reason: "granted",
    });
    assert.equal(decideLabel([], byAlice).reason, "not-opted-in");
    assert.equal(decideLabel(["Bot", "bot:fix", "robot"], byAlice).granted, false);
  });

  it("label: is not consent unless an account that may opt in applied it", () => {
    for (const grant of [
      grantBy("mallory"),
      grantBy(BOT),
      // No stable account id: the actor cannot be identified, so it is not a grant.
      grantBy("alice", ""),
      null,
    ]) {
      const decision = decideLabel(["bot"], readable(grant));
      assert.equal(decision.granted, false, JSON.stringify(grant));
      assert.equal(decision.reason, "granter-untrusted");
      assert.equal(decision.authorTrusted, true);
    }
    assert.equal(decideLabel(["bot"], readable(grantBy("bob"))).granted, true);
  });

  it("label: is not consent when who applied it was not read or could not be", () => {
    const notRead = decideLabel(["bot"]);
    assert.equal(notRead.granted, false);
    assert.equal(notRead.reason, "unreadable");
    assert.equal(decideLabel(["bot"], unreadable()).reason, "unreadable");
    assert.equal(decideLabel(["bot"], unreadable("rate-limited")).reason, "rate-limited");
    // Without the label nobody needs to be asked.
    assert.equal(decideLabel([]).reason, "not-opted-in");
  });

  it("label: asks the installation's role check by stable account id when there is one", () => {
    const asked: string[] = [];
    const roles = {
      ...ctx,
      mayOptIn: (actor: { id: string }) => {
        asked.push(actor.id);
        return actor.id === "1002";
      },
    };
    const decide = (grant: ConsentGrant) =>
      evaluateConsent(
        label,
        consentFactsFrom(readable(pull({ labels: ["bot"] })), undefined, readable(grant)),
        roles,
      );
    // alice is on the allowlist but does not hold the role; the renamed account 1002 does.
    assert.equal(decide(grantBy("alice", "1001")).reason, "granter-untrusted");
    assert.equal(decide(grantBy("renamed-maintainer", "1002")).granted, true);
    // The bot never opts a pull request in, whatever the role check would say.
    assert.equal(decide(grantBy(BOT, "1002")).granted, false);
    assert.deepEqual(asked, ["1001", "1002"]);
  });

  it("reviewer: grants only when the bot account itself is requested", () => {
    const decide = (logins: string[]) =>
      evaluateConsent(
        reviewer,
        consentFactsFrom(
          readable(pull({ requestedReviewers: logins.map((login) => ({ login })) })),
        ),
        ctx,
      );
    assert.equal(decide(["bob", BOT]).granted, true);
    assert.equal(decide(["bob"]).reason, "not-opted-in");
  });

  it("command: follows the stored record and re-checks who gave it", () => {
    const decide = (stored: CommandConsentRecord | null) =>
      evaluateConsent(command, consentFactsFrom(readable(pull()), readable(stored)), ctx);
    assert.equal(decide(record()).granted, true);
    assert.equal(decide(null).reason, "not-opted-in");
    assert.equal(decide(record({ state: "off" })).reason, "opted-out");
    // mallory was trusted when the record was written and is not any more.
    assert.equal(decide(record({ by: "mallory" })).granted, false);
    assert.equal(decide(record({ by: BOT })).granted, false);
  });

  it("command: is not granted when the store was never read", () => {
    const decision = evaluateConsent(command, consentFactsFrom(readable(pull())), ctx);
    assert.equal(decision.granted, false);
    assert.equal(decision.reason, "unreadable");
  });

  it("branch: grants only on a full pattern match", () => {
    const decide = (headBranch: string) =>
      evaluateConsent(branch, consentFactsFrom(readable(pull({ headBranch }))), ctx);
    assert.equal(decide("hail/widget").granted, true);
    assert.equal(decide("hail/a/b").granted, false);
    assert.equal(decide("feature/hail/widget").granted, false);
  });

  it("checks the author first: an untrusted author is refused whatever the signal says", () => {
    const facts = consentFactsFrom(
      readable(pull({ author: { login: "mallory" }, labels: ["bot"], headBranch: "hail/x" })),
      readable(record()),
    );
    for (const policy of [label, command, branch]) {
      assert.deepEqual(evaluateConsent(policy, facts, ctx), {
        mode: policy.mode,
        granted: false,
        authorTrusted: false,
        reason: "author-untrusted",
      });
    }
  });

  it("fails closed on every unreadable input, in every mode", () => {
    for (const policy of [label, reviewer, command, branch]) {
      for (const why of ["unreadable", "rate-limited"] as const) {
        const decision = evaluateConsent(policy, consentFactsFrom(unreadable(why)), ctx);
        assert.equal(decision.granted, false);
        assert.equal(decision.authorTrusted, false);
        assert.equal(decision.reason, why);
      }
    }
    const author = readable("alice");
    const gone = unreadable();
    const partial = {
      author,
      labels: gone,
      labelGrant: gone,
      requestedReviewers: gone,
      headBranch: gone,
      command: gone,
    };
    for (const policy of [label, reviewer, command, branch]) {
      const decision = evaluateConsent(policy, partial, ctx);
      assert.equal(decision.granted, false, policy.mode);
      assert.equal(decision.authorTrusted, true);
      assert.equal(decision.reason, "unreadable");
    }
  });

  it("fails closed on a policy it cannot evaluate", () => {
    const facts = consentFactsFrom(readable(pull({ labels: [""], headBranch: "x" })));
    const bad: ConsentPolicy[] = [
      { mode: "label", label: "" },
      { mode: "branch", pattern: "" },
      { mode: "mystery" } as unknown as ConsentPolicy,
    ];
    for (const policy of bad) {
      const decision = evaluateConsent(policy, facts, ctx);
      assert.equal(decision.granted, false);
      assert.equal(decision.reason, "policy-invalid");
    }
  });
});

describe("snapshot conversions", () => {
  it("keeps a failed read unreadable instead of reporting consent as absent", () => {
    const failed = evaluateConsent(label, consentFactsFrom(unreadable("rate-limited")), ctx);
    assert.deepEqual(toReadableConsent(failed), {
      ok: false,
      why: "rate-limited",
      detail: "author could not be read",
    });
    const absent = evaluateConsent(label, consentFactsFrom(readable(pull())), ctx);
    assert.deepEqual(toReadableConsent(absent), readable({ granted: false, authorTrusted: true }));
    assert.deepEqual(toConsentState(absent), { granted: false, authorTrusted: true });
  });
});

describe("compileBranchPattern", () => {
  const matches = (pattern: string, name: string): boolean =>
    compileBranchPattern(pattern)?.(name) ?? false;

  it("treats * as one segment, ** as any depth and ? as one character", () => {
    assert.equal(matches("hail/*", "hail/x"), true);
    assert.equal(matches("hail/*", "hail/"), true);
    assert.equal(matches("hail/**", "hail/a/b"), true);
    assert.equal(matches("v?", "v1"), true);
    assert.equal(matches("v?", "v/"), false);
    assert.equal(matches("release", "release"), true);
    assert.equal(matches("release", "release-2"), false);
  });

  it("matches metacharacters literally and is case-sensitive", () => {
    assert.equal(matches("a.b+(c)", "a.b+(c)"), true);
    assert.equal(matches("a.b", "axb"), false);
    assert.equal(matches("[ab]", "a"), false);
    assert.equal(matches("Hail/*", "hail/x"), false);
  });

  it("refuses unusable patterns and over-long branch names", () => {
    assert.equal(compileBranchPattern(""), null);
    assert.equal(compileBranchPattern("hail /*"), null);
    assert.equal(compileBranchPattern("*a".repeat(9)), null);
    assert.equal(compileBranchPattern("x".repeat(201)), null);
    assert.equal(matches("**", "x".repeat(256)), false);
  });
});
