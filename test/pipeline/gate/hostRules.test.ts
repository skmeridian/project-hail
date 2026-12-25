import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  Actor,
  ApprovalRecord,
  MergeTerms,
  RulesLeftToHost,
} from "../../../src/forge/types.js";
import { hostRules } from "../../../src/pipeline/gate/hostRules.js";
import { NO_HOST_RULES } from "../../../src/pipeline/gate/inputs.js";
import type { ChecksInput, HostRules } from "../../../src/pipeline/gate/inputs.js";
import { rateLimited, readable, unreadable } from "../../../src/pipeline/types.js";
import type { PrSnapshot } from "../../../src/pipeline/types.js";
import { BOT_ID, HEAD, context, passingSnapshot } from "./fixtures.js";

type Host = Extract<HostRules, { state: "read" }>;

const person = (id: string): Actor => ({ login: `user-${id}`, id, isBot: false });
const AUTHOR = person("2001");
const PUSHER = person("2002");
const approves = (id: string, over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  ...{ approver: person(id), state: "approved", commit: HEAD, canApprove: true },
  at: "2026-01-02T00:00:00Z",
  ...over,
});
const source = (
  terms: Partial<MergeTerms>,
  over: Partial<RulesLeftToHost> = {},
): RulesLeftToHost => ({
  rules: [],
  terms: {
    ...{ approvals: 0, extraForBotAuthor: false, codeOwners: false },
    ...terms,
  },
  ...{ mayBypass: null, confirmable: true, ...over },
});

interface Case {
  readonly sources: readonly RulesLeftToHost[];
  readonly approvers?: readonly ApprovalRecord[];
  readonly state?: "approved" | "review_required" | "none";
  readonly lastPusher?: Host["lastPusher"];
  readonly pull?: Readonly<Record<string, unknown>>;
  readonly botId?: string | null;
  readonly hidden?: Host["hidden"];
  readonly unpushed?: true;
}

function decide(c: Case): { readonly result: unknown; readonly message: string } {
  const base = passingSnapshot();
  if (!base.pr.ok) throw new Error("the fixture has a pull request");
  const snapshot: PrSnapshot = {
    ...base,
    pr: readable({ ...base.pr.value, author: AUTHOR, ...c.pull }),
    approval: readable({ state: c.state ?? "approved", approvers: c.approvers ?? [] }),
  };
  const host: Host = {
    ...{ state: "read", sources: c.sources, hidden: c.hidden ?? null },
    lastPusher: c.lastPusher ?? readable(PUSHER),
    ...(c.unpushed === true ? { unpushed: true } : {}),
  };
  const checks: ChecksInput = { head: HEAD, verdict: "green", hostRules: host };
  const botId = c.botId === undefined ? BOT_ID : c.botId;
  const gate = context({ checks, replyAuthors: { botId, trustedIds: [] } });
  const found = hostRules.check(snapshot, gate);
  return found === "pass"
    ? { result: "pass", message: "" }
    : { result: [found.reason, found.stop], message: found.message };
}
const HIDDEN = [{ rules: "rulesets", permission: "Metadata: read" }];
const PARKED = ["approvals-missing", "park"];

describe("the code host's rules, where Hail may be able to bypass them", () => {
  const two = [source({ approvals: 2 })];

  it("pass with enough people at exactly this head, and wait with one fewer", () => {
    assert.equal(
      decide({ sources: two, approvers: [approves("1"), approves("2")] }).result,
      "pass",
    );
    const { result, message } = decide({ sources: two, approvers: [approves("1")] });
    assert.deepEqual(result, PARKED);
    assert.match(message, /2 needed, 1 counted/u);
    assert.ok(message.includes(HEAD.slice(0, 7)));
  });

  it("never count an approval that might not count for the host", () => {
    const cases: Readonly<Record<string, ApprovalRecord>> = {
      "an older head": approves("2", { commit: "e".repeat(40) }),
      "no commit": { approver: person("2"), state: "approved", canApprove: true, at: "x" },
      "the same person twice": approves("1"),
      Hail: approves(BOT_ID),
      "the author": approves("2001"),
      "the last pusher": approves("2002"),
      "another bot": approves("2", { approver: { ...person("2"), isBot: true } }),
      "nobody knows whether it is a bot": approves("2", { approver: { login: "x", id: "2" } }),
      "no right to approve": approves("2", { canApprove: false }),
      "a right nobody stated": { approver: person("2"), state: "approved", commit: HEAD, at: "x" },
      "an account without an id": approves("2", { approver: { login: "ghost", isBot: false } }),
    };
    for (const [name, record] of Object.entries(cases)) {
      const { result } = decide({ sources: two, approvers: [approves("1"), record] });
      assert.deepEqual(result, PARKED, name);
    }
  });

  it("take each person's latest word", () => {
    const later = approves("2", { state: "changes_requested", at: "2026-01-03T00:00:00Z" });
    for (const pair of [
      [approves("2"), later],
      [later, approves("2")],
    ]) {
      const { result } = decide({ sources: two, approvers: [approves("1"), ...pair] });
      assert.deepEqual(result, PARKED);
    }
  });

  it("need the host's own verdict as well, never instead", () => {
    const approvers = [approves("1"), approves("2")];
    for (const state of ["review_required", "none"] as const) {
      assert.deepEqual(decide({ sources: two, approvers, state }).result, PARKED);
    }
    assert.deepEqual(decide({ sources: two, approvers: [], state: "approved" }).result, PARKED);
  });

  it("count nobody while the last pusher or the author is not known", () => {
    const approvers = [approves("1"), approves("2")];
    const unknown = ["last-pusher-unknown", "wait"];
    const at = (lastPusher: Host["lastPusher"]) => {
      const host: Host = { state: "read", sources: two, hidden: null, lastPusher };
      const checks: ChecksInput = { head: HEAD, verdict: "green", hostRules: host };
      const base = passingSnapshot({ approval: readable({ state: "approved", approvers }) });
      const found = hostRules.check(base, context({ checks }));
      return found === "pass" ? found : [found.reason, found.stop];
    };
    assert.deepEqual(at(null), ["last-pusher-unknown", "refuse"], "waiting cannot help there");
    assert.deepEqual(at(readable(null)), unknown);
    assert.deepEqual(at(unreadable("unreadable", "refused")), ["unreadable", "wait"]);
    assert.deepEqual(at(rateLimited(new Date(0))), ["rate-limited", "wait"]);
    const nameless = decide({ sources: two, approvers, pull: { author: { login: "ghost" } } });
    assert.deepEqual(nameless.result, PARKED);
    const fork = decide({ sources: two, approvers, pull: { headIsFork: true } });
    assert.deepEqual(fork.result, ["last-pusher-unknown", "refuse"]);
    const self = decide({ sources: two, approvers, botId: null });
    assert.deepEqual(self.result, ["own-account-unknown", "refuse"]);
  });

  it("ask for one approval more when the rule does and the author is not known to be a person", () => {
    const sources = [source({ approvals: 1, extraForBotAuthor: true })];
    const approvers = [approves("1")];
    assert.equal(decide({ sources, approvers }).result, "pass");
    for (const isBot of [true, undefined]) {
      const author = { login: "x", id: "2001", ...(isBot === undefined ? {} : { isBot }) };
      assert.deepEqual(decide({ sources, approvers, pull: { author } }).result, PARKED);
    }
  });

  it("refuse and name what Hail cannot check", () => {
    const { result, message } = decide({
      sources: [source({ codeOwners: true }, { rules: ["required_deployments"] })],
    });
    assert.deepEqual(result, ["host-rules-bypass", "refuse"]);
    assert.match(message, /does not check yet: `required_deployments`, `code owner review`\./u);
    assert.match(message, /off the bypass list of the ruleset/u);
    const classic = source({}, { rules: ["signed commits"], confirmable: false });
    const other = source({}, { rules: ["code_scanning"], mayBypass: false });
    const { message: text } = decide({ sources: [classic, other] });
    assert.match(text, /a limit of Hail, not a mistake in the setup/u);
    assert.doesNotMatch(text, /bypass list|code_scanning/u);
  });

  it("keep a name in one code span, whatever it holds", () => {
    const rules = [`x\` @alice <!-- a -->\n/merge ${"y".repeat(200)}`];
    const { message } = decide({ sources: [source({}, { rules })] });
    assert.equal(message.split("`").length, 3);
    assert.doesNotMatch(message, /[@<>\n]/u);
  });
});

describe("the code host's rules, where the account is bound by them", () => {
  const bound = { mayBypass: false } as const;

  it("take the host's verdict as proof, and still ask for it", () => {
    for (const terms of [{ approvals: 2 }, { codeOwners: true }]) {
      const sources = [source(terms, bound)];
      assert.equal(decide({ sources, state: "approved" }).result, "pass");
      assert.deepEqual(decide({ sources, state: "review_required" }).result, PARKED);
    }
  });

  it("leave to the host what Hail cannot check", () => {
    const sources = [source({}, { rules: ["required_signatures"], ...bound })];
    assert.equal(decide({ sources }).result, "pass");
  });

  it("do not vouch for another source that is not bound", () => {
    const sources = [source({ approvals: 1 }, bound), source({ approvals: 1 })];
    assert.deepEqual(decide({ sources, state: "approved" }).result, PARKED);
  });
});

describe("what is known of the code host's rules", () => {
  const at = (rules: HostRules): unknown => {
    const checks: ChecksInput = { head: HEAD, verdict: "green", hostRules: rules };
    const found = hostRules.check(passingSnapshot(), context({ checks }));
    return found === "pass" || !("stop" in found) ? found : [found.reason, found.stop];
  };

  it("passes when there are none, or when the host has no way to tell them", () => {
    assert.equal(at(NO_HOST_RULES), "pass");
    assert.equal(at({ state: "not-asked" }), "pass");
  });

  it("never passes when they could not be read: it waits, and refuses what stays hidden", () => {
    assert.deepEqual(at({ state: "unread", cause: unreadable() }), ["unreadable", "wait"]);
    const later = rateLimited(new Date("2026-01-01T01:00:00Z"));
    assert.deepEqual(at({ state: "unread", cause: later }), ["rate-limited", "wait"]);
    assert.deepEqual(at({ state: "read", sources: [], hidden: HIDDEN, lastPusher: null }), [
      "required-unread",
      "refuse",
    ]);
  });
});

describe("a commit that was never pushed", () => {
  const approvers = [approves("1"), approves("2")];
  const open = ["approvals-after-push", "park"];
  const unpushed = { unpushed: true, approvers, state: "approved" } as const;

  it("needs its approvals after the push, bound account or not, whoever approved before", () => {
    for (const mayBypass of [false, null, true]) {
      const sources = [source({ approvals: 1 }, { mayBypass })];
      assert.deepEqual(decide({ sources, ...unpushed }).result, open, String(mayBypass));
    }
    const owners = [source({ codeOwners: true }, { mayBypass: false })];
    assert.deepEqual(decide({ sources: owners, ...unpushed }).result, open);
    assert.equal(decide({ sources: [source({})], ...unpushed }).result, "pass");
  });

  it("is refused by whatever refuses a pushed one", () => {
    const refusals: readonly [Partial<Case>, string][] = [
      [{ sources: [source({ approvals: 1, codeOwners: true })] }, "host-rules-bypass"],
      [{ sources: [source({}, { rules: ["merge_queue"] })] }, "host-rules-bypass"],
      [{ hidden: HIDDEN }, "required-unread"],
      [{ botId: null }, "own-account-unknown"],
      [{ pull: { headIsFork: true } }, "last-pusher-unknown"],
    ];
    for (const [over, reason] of refusals) {
      const { result } = decide({ sources: [source({ approvals: 1 })], ...unpushed, ...over });
      assert.deepEqual(result, [reason, "refuse"]);
    }
  });
});
