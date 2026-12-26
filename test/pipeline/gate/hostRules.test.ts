import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";

import type {
  Actor,
  ApprovalRecord,
  MergeTerms,
  RulesLeftToHost,
} from "../../../src/forge/types.js";
import type { BotAccounts } from "../../../src/forge/types.js";
import { hostRules, openPush } from "../../../src/pipeline/gate/hostRules.js";
import { NO_HOST_RULES } from "../../../src/pipeline/gate/inputs.js";
import type { ChecksInput, GateConfig, HostRules } from "../../../src/pipeline/gate/inputs.js";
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
    ...{
      approvals: 0,
      extraForBotAuthor: false,
      codeOwners: false,
      methods: null,
      queue: false,
      signed: false,
    },
    ...terms,
  },
  ...{ mayBypass: null, confirmable: true, ...over },
});

interface Case {
  readonly sources: readonly RulesLeftToHost[];
  readonly approvers?: readonly ApprovalRecord[];
  readonly state?: "approved" | "changes_requested" | "review_required" | "none";
  readonly lastPusher?: Host["lastPusher"];
  readonly unsigned?: Host["unsigned"];
  readonly plan?: GateConfig["plannedMerge"];
  readonly pull?: Readonly<Record<string, unknown>>;
  readonly botId?: string | null;
  readonly hidden?: Host["hidden"];
  readonly unpushed?: true;
  readonly pushUnknown?: Host["pushUnknown"];
  readonly bots?: BotAccounts;
}
const DIRECT = { mode: "direct", strategy: "squash" };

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
    ...(c.pushUnknown === undefined ? {} : { pushUnknown: c.pushUnknown }),
    unsigned: c.unsigned ?? null,
  };
  const checks: ChecksInput = { head: HEAD, verdict: "green", hostRules: host };
  const botId = c.botId === undefined ? BOT_ID : c.botId;
  const gate = context(
    { checks, replyAuthors: { botId, trustedIds: [], ...(c.bots ? { bots: c.bots } : {}) } },
    { plannedMerge: c.plan ?? DIRECT },
  );
  const found = hostRules.check(snapshot, gate);
  return found === "pass"
    ? { result: "pass", message: "" }
    : { result: [found.reason, found.stop], message: found.message };
}
const HIDDEN = [{ rules: "rulesets", permission: "Metadata: read" }];
const EMPTY: Host = {
  ...{ state: "read", sources: [], hidden: null, lastPusher: null, unsigned: null },
};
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

  it("never count another bot that works from the account of a person", () => {
    const approvers = [
      approves("1"),
      approves("2", { approver: { ...person("2"), login: "Old" } }),
    ];
    const counted = (ids: string[], logins: string[]) =>
      decide({ sources: two, approvers, bots: { ids, logins } }).result;
    assert.equal(counted([BOT_ID], ["other"]), "pass");
    assert.deepEqual(counted(["2"], []), PARKED);
    assert.deepEqual(counted([], ["old"]), PARKED);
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
    const open = decide({ sources: two, approvers, state: "changes_requested" });
    assert.deepEqual(open.result, PARKED);
    assert.match(open.message, /can dismiss it on the code host/u);
  });

  it("count nobody while the last pusher or the author is not known", () => {
    const approvers = [approves("1"), approves("2")];
    const unknown = ["last-pusher-unknown", "wait"];
    const at = (lastPusher: Host["lastPusher"]) => {
      const host: Host = { state: "read", sources: two, hidden: null, lastPusher, unsigned: null };
      const checks: ChecksInput = { head: HEAD, verdict: "green", hostRules: host };
      const base = passingSnapshot({ approval: readable({ state: "approved", approvers }) });
      const found = hostRules.check(base, context({ checks }, { plannedMerge: DIRECT }));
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

describe("signed commits", () => {
  const sources = [source({ signed: true })];
  const sha = (digit: number) => String(digit).repeat(40);

  it("pass only when the code host verified every commit", () => {
    assert.equal(decide({ sources, unsigned: readable([]) }).result, "pass");
    const { result, message } = decide({ sources, unsigned: readable([sha(1)]) });
    assert.deepEqual(result, ["commits-not-signed", "refuse"]);
    assert.match(message, /verified: 1111111\. Hail does not sign its own commits/u);
    const seven = readable([1, 2, 3, 4, 5, 6, 7].map(sha));
    assert.match(decide({ sources, unsigned: seven }).message, /5555555 and 2 more\./u);
  });

  it("wait for a list that cannot be read, and refuse where the code host never tells", () => {
    const unread = decide({ sources, unsigned: unreadable("unreadable", "cut off") });
    assert.deepEqual(unread.result, ["unreadable", "wait"]);
    const never = decide({ sources });
    assert.deepEqual(never.result, ["host-rules-bypass", "refuse"]);
    assert.match(never.message, /`signed commits`/u);
  });

  it("are looked at for a bound account too: in shadow mode no merge would tell", () => {
    const bound = [source({ signed: true }, { mayBypass: false })];
    const at = (over: Partial<Case>) => decide({ sources: bound, ...over }).result;
    assert.deepEqual(at({ unsigned: readable([sha(1)]) }), ["commits-not-signed", "refuse"]);
    assert.deepEqual(at({ unsigned: unreadable() }), ["unreadable", "wait"]);
    assert.equal(at({ unsigned: readable([]) }), "pass");
    assert.equal(at({}), "pass", "a host that never tells holds the account to the rule itself");
  });

  it("are missing on a commit that was never pushed, because Hail signs nothing", () => {
    for (const mayBypass of [false, null]) {
      const asked = [source({ signed: true, approvals: 1 }, { mayBypass })];
      for (const unsigned of [readable([]), readable([sha(1)]), unreadable()]) {
        const { result, message } = decide({ sources: asked, unsigned, unpushed: true });
        assert.deepEqual(result, ["commits-not-signed", "refuse"]);
        assert.ok(message.includes(`verified: ${HEAD.slice(0, 7)}`));
      }
    }
  });

  it("refuse a rebase merge, which writes commits that nobody signed", () => {
    const rebase = { mode: "direct", strategy: "rebase" };
    const unsigned = readable([]);
    for (const mayBypass of [null, true, false]) {
      const asked = [source({ signed: true }, { mayBypass })];
      const { result, message } = decide({ sources: asked, unsigned, plan: rebase });
      assert.deepEqual(result, ["rebase-loses-signatures", "refuse"], String(mayBypass));
      assert.match(message, /`merge\.strategy` to `squash` or `merge`\./u);
    }
    const linear = [...sources, source({ methods: ["squash", "rebase"] })];
    assert.match(decide({ sources: linear, unsigned, plan: rebase }).message, /to `squash`\./u);
    const only = [source({ signed: true, methods: ["rebase"] })];
    assert.match(decide({ sources: only, unsigned, plan: rebase }).message, /no other merge/u);
  });

  it("let a rebase pass without that rule, by a person, and through a queue", () => {
    const unsigned = readable([]);
    const rebase = (mode: string) => ({ mode, strategy: "rebase" });
    assert.equal(decide({ sources: [source({})], plan: rebase("direct") }).result, "pass");
    for (const mode of ["manual", "queue"]) {
      assert.equal(decide({ sources, unsigned, plan: rebase(mode) }).result, "pass", mode);
    }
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

describe("the merge Hail plans, held against the code host's rules", () => {
  for (const mayBypass of [false, true, null]) {
    it(`must use the queue and an allowed method (may bypass: ${String(mayBypass)})`, () => {
      const plan = (mode: string, strategy = "squash") => ({ mode, strategy });
      const queue = [source({ queue: true }, { mayBypass })];
      assert.equal(decide({ sources: queue, plan: plan("queue") }).result, "pass");
      for (const mode of ["direct", "auto-merge"]) {
        const { result } = decide({ sources: queue, plan: plan(mode) });
        assert.deepEqual(result, ["merge-queue-required", "refuse"]);
      }
      const linear = [source({ methods: ["squash", "rebase"] }, { mayBypass })];
      assert.equal(decide({ sources: linear, plan: plan("direct") }).result, "pass");
      const merge = decide({ sources: linear, plan: plan("direct", "merge") });
      assert.deepEqual(merge.result, ["merge-method-not-allowed", "refuse"]);
      assert.match(merge.message, /Allowed: squash, rebase\./u);
      for (const mode of ["manual", "dry-run"]) {
        const sources = [...queue, ...linear];
        assert.equal(decide({ sources, plan: plan(mode, "merge") }).result, "pass");
      }
    });
  }
});

/** Whether source text calls, or takes out, the operation that approves a pull request. */
const callsApprove = (source: string): boolean =>
  /\breviews\s*(?:\??\.\s*approve\b|(?:\?\.)?\s*\[\s*["'`]approve)/u.test(source) ||
  /\{[^{}]*\bapprove\b[^{}]*\}\s*=\s*[^;]*\breviews\b/u.test(source);

describe("what is known of the code host's rules", () => {
  const at = (rules: HostRules): unknown => {
    const checks: ChecksInput = { head: HEAD, verdict: "green", hostRules: rules };
    const found = hostRules.check(passingSnapshot(), context({ checks }));
    return found === "pass" || !("stop" in found) ? found : [found.reason, found.stop];
  };

  it("nothing in src approves a pull request, because a bound host would count that approval", () => {
    // `approvals-missing` trusts the host's own review decision where the account is bound. That
    // decision counts every approval, so one by Hail would let Hail meet the rule by itself.
    const src = new URL("../../../src/", import.meta.url);
    const calls = readdirSync(src, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      // The adapters offer the call; here it is about who makes it.
      .filter((file) => file.endsWith(".ts") && !file.startsWith("forge/"))
      .filter((file) => callsApprove(readFileSync(new URL(file, src), "utf8")));
    assert.deepEqual(calls, []);
    for (const call of [
      "await host.reviews.approve(pr.ref, body)",
      "const { approve } = scope.host.reviews;",
      "host.reviews\n  .approve(pr)",
      'host.reviews["approve"](pr)',
      "const { reviews } = host; await reviews?.approve(pr)",
    ]) {
      assert.equal(callsApprove(call), true, call);
    }
    assert.equal(callsApprove("approve: settings.commands.approve,"), false);
  });

  it("passes when there are none, or when the host has no way to tell them", () => {
    assert.equal(at(NO_HOST_RULES), "pass");
    assert.equal(at({ state: "not-asked" }), "pass");
  });

  it("never passes when they could not be read: it waits, and refuses what stays hidden", () => {
    assert.deepEqual(at({ state: "unread", cause: unreadable() }), ["unreadable", "wait"]);
    const later = rateLimited(new Date("2026-01-01T01:00:00Z"));
    assert.deepEqual(at({ state: "unread", cause: later }), ["rate-limited", "wait"]);
    assert.deepEqual(at({ ...EMPTY, hidden: HIDDEN }), ["required-unread", "refuse"]);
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

describe("a right to push that nobody can know", () => {
  it("refuses, and says why without naming a rule", () => {
    const { result, message } = decide({ sources: [], pushUnknown: "refuse" });
    assert.deepEqual(result, ["push-permission-unknown", "refuse"]);
    assert.match(message, /may only read can push nowhere/u);
    assert.match(message, /permission to write contents/u);
    assert.equal(message.includes("restricted pushes"), false);
  });

  it("is left to whoever carries out the pass in shadow mode, and hides no other rule", () => {
    const pushUnknown = "leave-open";
    assert.equal(decide({ sources: [], pushUnknown }).result, "pass");
    const { result } = decide({ sources: [source({ approvals: 1 })], pushUnknown });
    assert.deepEqual(result, PARKED);
    const open = openPush({ ...EMPTY, pushUnknown });
    assert.deepEqual(
      [open?.predicate, open?.reason, open?.stop],
      ["host-rules", "push-permission-unknown", "park"],
    );
    for (const rules of [EMPTY, { ...EMPTY, pushUnknown: "refuse" } as const]) {
      assert.equal(openPush(rules), null);
    }
  });
});
