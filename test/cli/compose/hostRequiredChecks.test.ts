import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeGateStep } from "../../../src/cli/compose/gateStep.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Db } from "../../../src/core/db.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type {
  CheckRun,
  CodeHost,
  ForgeRegistry,
  RequiredCheck,
  PullRequest,
  PullRequests,
  RequiredChecks,
  UnevaluatedRule,
} from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { NO_HOST_RULES } from "../../../src/pipeline/gate/inputs.js";
import type { ChecksInput } from "../../../src/pipeline/gate/inputs.js";
import { hostRules } from "../../../src/pipeline/gate/hostRules.js";
import { checksGreen } from "../../../src/pipeline/gate/predicates.js";
import { gateBlockedNotice } from "../../../src/pipeline/notices.js";
import { readable } from "../../../src/pipeline/types.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";
import { capabilities, pull } from "../../pipeline/consent/support.js";
import { context, passingSnapshot } from "../../pipeline/gate/fixtures.js";

const HEAD = "a".repeat(40);
const run = (name: string, patch: Partial<CheckRun> = {}): CheckRun => ({
  ...{ name, status: "completed", conclusion: "success", headSha: HEAD, sourceId: "app:1" },
  ...patch,
});
const requires = (...checks: RequiredCheck[]): RequiredChecks => ({ checks, unread: null });
const hidden = (mayBypass: boolean | null, ...checks: RequiredCheck[]): RequiredChecks => ({
  checks,
  unread: { parts: [{ rules: "rulesets", permission: "Metadata: read" }], mayBypass },
});

/** The gate's checks fact over a host that answers `answer`; null is a host that cannot tell. */
function gate(
  answer: RequiredChecks | Error | null,
  checks: Raw = { allow_no_checks: true },
  prs: Partial<PullRequests> = {},
  mode?: WriteMode,
) {
  const log = new MemoryLogger();
  const asked: string[] = [];
  const requiredFor = (_repo: unknown, branch: string): Promise<RequiredChecks | null> => {
    asked.push(branch);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  const plain = {
    capabilities: capabilities(),
    checks: answer === null ? {} : { requiredFor },
    prs,
  } as unknown as CodeHost;
  // Only the mode is taken from the guard: the parts of this host are not whole enough to wrap.
  const host =
    mode === undefined
      ? plain
      : guardWrites(new FakeCodeHost({ forgeId: "main" }), () => mode, { log });
  if (mode !== undefined) Object.assign(host, { checks: plain.checks });
  const forges = { defaultForgeId: "main", get: () => host } as unknown as ForgeRegistry;
  const config = parseConfig(minimal({ repos: { "octo-org/widgets": { checks } } }));
  const unasked = () => Promise.reject(new Error("no test here asks for it"));
  const step = composeGateStep({
    config,
    forges,
    db: {} as Db,
    clock: new FakeClock(),
    log,
    scans: { scans: unasked, runScans: unasked },
    registry: { spans: () => [] },
    reviewerTemplate: "PROMPT",
    effects: { get: unasked },
    runtimeConfig: { get: unasked },
    mergeLine: new MemoryMergeLine(new FakeClock()),
  });
  const read = (...runs: CheckRun[]): Promise<ChecksInput> =>
    step.facts.checks(pull(), { ok: true, value: runs });
  return { read, log, asked };
}
/** Reason and kind of stop of the real gate predicate, or `pass`. */
function decide(checks: ChecksInput): unknown {
  const snapshot = { pr: { ok: true, value: { headSha: HEAD } } } as never;
  const context = { inputs: { checks }, config: { fixOnRedChecks: true } } as never;
  const result = checksGreen.check(snapshot, context);
  return result === "pass" || !("stop" in result) ? result : [result.reason, result.stop];
}

/** The same for the condition on the rules about the merge, when nobody has approved. */
function decideRules(checks: ChecksInput): unknown {
  const approval = readable({ state: "none" as const, approvers: [] });
  const result = hostRules.check(passingSnapshot({ approval }), context({ checks }));
  return result === "pass" || !("stop" in result) ? result : [result.reason, result.stop];
}

describe("checks the code host requires for the base branch", () => {
  it("waits for one that has not reported and that the configuration does not name", async () => {
    const { read, asked } = gate(requires({ name: "build", sourceId: "app:1" }));
    for (const runs of [[], [run("lint")], [run("build", { sourceId: "app:2" })]]) {
      const input = await read(...runs);
      assert.deepEqual([input.verdict, input.reason], ["pending", "checks-not-reported"]);
      assert.deepEqual(decide(input), ["checks-pending", "park"]);
    }
    assert.equal(decide(await read(run("build"))), "pass");
    assert.equal((await read(run("build", { conclusion: "failure" }))).verdict, "red");
    assert.deepEqual(new Set(asked), new Set(["main"]), "asked for the base branch");
  });

  it("matches an App whose results also name the workflow, and no longer id", async () => {
    const { read } = gate(requires({ name: "build", sourceId: "app:1" }));
    const from = (sourceId: string) => read(run("build", { sourceId }));
    assert.equal((await from("app:1:workflow:.github/workflows/ci.yml")).verdict, "green");
    assert.equal((await from("app:15")).verdict, "pending");
  });

  it("matches by name alone where the host names no producer", async () => {
    const { read } = gate(requires({ name: "build" }));
    assert.equal((await read(run("build", { sourceId: "user:7" }))).verdict, "green");
    const unnamed: CheckRun = {
      ...{ name: "build", status: "completed", conclusion: "success", headSha: HEAD },
    };
    assert.equal((await read(unnamed)).verdict, "pending", "a result nobody signed proves nothing");
    const mixed = await read(
      run("build"),
      run("build", { ...{ sourceId: "user:7" }, conclusion: "failure" }),
    );
    assert.equal(mixed.verdict, "red");
  });

  it("counts together with the configured checks, and cannot be ignored", async () => {
    const checks = { required: [{ name: "lint", source: "app:1" }], ignore: ["*"] };
    const both = gate(requires({ name: "build" }), { ...checks, ignore: ["build"] });
    assert.equal((await both.read(run("build"))).verdict, "pending");
    assert.equal((await both.read(run("lint"))).verdict, "pending");
    assert.equal((await both.read(run("lint"), run("build"))).verdict, "green");
    // A configured name without a producer stays refused, also when the host names the check.
    const unbound = gate(requires({ name: "build" }), { required: ["build"] });
    assert.equal((await unbound.read(run("build"))).reason, "required-unbound");
  });

  it("does not count when the configuration says so, and is not known where the host cannot tell", async () => {
    const off = { use_branch_protection: false, allow_no_checks: true };
    const workflow = { kind: "workflow", name: "ci.yml in repository 7" } as const;
    const answer = { ...requires({ name: "build" }), unevaluated: [workflow] };
    assert.equal((await gate(answer, off).read()).verdict, "green");
    assert.equal((await gate(null).read()).verdict, "green");
  });
});

describe("rules of the code host that could not be read", () => {
  const refused = ["required-unread", "refuse"];

  it("refuse the merge when the bot account may bypass them or nobody says", async () => {
    for (const mayBypass of [null, true]) {
      const { read } = gate(hidden(mayBypass, { name: "build" }));
      assert.deepEqual(decide(await read(run("build"))), refused);
      assert.deepEqual(decide(await read()), refused);
      assert.equal((await read(run("build", { conclusion: "failure" }))).verdict, "red");
    }
  });

  it("refuse also when the configuration names the checks that passed", async () => {
    const named = { required: [{ name: "build", source: "app:1" }] };
    const input = await gate(hidden(null), named).read(run("build"));
    assert.deepEqual(decide(input), refused);
  });

  it("are one reason with one text for both conditions, said once in the notice", async () => {
    const checks = await gate(hidden(null, { name: "build" })).read(run("build"));
    const given = context({ checks });
    const blockers = [checksGreen, hostRules].map((condition) => {
      const found = condition.check(passingSnapshot(), given);
      assert.ok(found !== "pass" && "stop" in found, condition.id);
      return found;
    });
    const at = { threadKey: "octo-org/widgets#7", head: HEAD, retryTag: "bot:retry" };
    const { reason, why } = gateBlockedNotice(at, blockers);
    assert.deepEqual([reason, why], ["required-unread", blockers[1]?.message]);
  });

  it("name what was not read, the permission, and what does not help", async () => {
    const input = await gate(hidden(null)).read();
    const snapshot = { pr: { ok: true, value: { headSha: HEAD } } } as never;
    const result = checksGreen.check(snapshot, { inputs: { checks: input } } as never);
    const text = result !== "pass" && "message" in result ? result.message : "";
    assert.match(text, /could not all be read: rulesets \(needs Metadata: read\)/u);
    assert.match(text, /Naming the checks in checks\.required does not lift this/u);
  });

  it("leave the gate to what it can see only for an account the host says is bound", async () => {
    const { read, log } = gate(hidden(false, { name: "build" }));
    assert.equal((await read()).verdict, "pending");
    assert.equal(decide(await read(run("build"))), "pass");
    assert.equal(log.events.length, 1);
  });

  it("are said once in the log", async () => {
    const { read, log } = gate(hidden(null));
    await read();
    await read();
    assert.deepEqual(log.events, [
      {
        name: "checks.required_unread",
        fields: {
          ...{ repo: "octo-org/widgets", branch: "main" },
          ...{ unread: ["rulesets"], mayBypass: "unknown" },
        },
      },
    ]);
  });

  it("are read again when the failure passes by itself", async () => {
    const limited = gate(new RateLimited("later", "primary", new Date(0)));
    const input = await limited.read(run("build"));
    assert.deepEqual([input.verdict, input.transient], ["unreadable", true]);
    assert.deepEqual(decide(input), ["checks-transient", "retry"], "a retry, never the refusal");
    const cut = new HostError("transient", "cut off");
    await assert.rejects(gate(cut).read(run("build")), cut);
  });
});

describe("rules of the code host that Hail read and cannot evaluate", () => {
  const ruled = (...unevaluated: UnevaluatedRule[]): RequiredChecks => ({
    ...requires({ name: "build" }),
    unevaluated,
  });
  const scan = { kind: "workflow", name: ".github/workflows/scan.yml in repository 77" } as const;
  const odd = { kind: "unknown", name: "invented_rule" } as const;
  function notice(checks: ChecksInput): string {
    const snapshot = { pr: { ok: true, value: { headSha: HEAD } } } as never;
    const result = checksGreen.check(snapshot, { inputs: { checks } } as never);
    return result !== "pass" && "message" in result ? result.message : "";
  }

  it("refuse the merge although every named check passed, and name the workflow", async () => {
    const input = await gate(ruled(scan)).read(run("build"));
    assert.deepEqual(decide(input), ["required-workflow", "refuse"]);
    assert.match(notice(input), /`\.github\/workflows\/scan\.yml in repository 77`/u);
    assert.match(notice(input), /does not evaluate required workflows yet/u);
  });

  it("refuse for a type of rule Hail does not know", async () => {
    const input = await gate(ruled(odd)).read(run("build"));
    assert.deepEqual(decide(input), ["unknown-rule", "refuse"]);
    assert.match(notice(input), /does not know: `invented_rule`/u);
    const both = await gate(ruled(odd, scan)).read(run("build"));
    assert.equal(both.reason, "required-workflow");
    assert.match(notice(both), /scan\.yml.*invented_rule/u);
  });

  it("do not hide a failed check, and stay quoted whatever they are called", async () => {
    const red = await gate(ruled(scan)).read(run("build", { conclusion: "failure" }));
    assert.equal(red.verdict, "red");
    const name = "x` @alice <!-- a -->\n/merge " + "y".repeat(200);
    const text = notice(await gate(ruled({ kind: "unknown", name })).read());
    assert.equal(text.split("`").length, 3, "one code span, which the name cannot close");
    assert.doesNotMatch(text, /[@<>\n]/u);
    assert.ok(text.length < 400);
  });
});

describe("the code host's rules about the merge itself", () => {
  const terms = {
    ...{
      approvals: 1,
      extraForBotAuthor: false,
      codeOwners: false,
      methods: null,
      queue: false,
      signed: false,
    },
  };
  const ruled = (over: Partial<typeof terms>): RequiredChecks => ({
    ...requires({ name: "build" }),
    leftToHost: [{ rules: [], terms: { ...terms, ...over }, mayBypass: null, confirmable: true }],
  });
  const alice = { login: "alice", id: "1001", isBot: false };
  const pusher = ({ hostRules: rules }: ChecksInput) =>
    rules.state === "read" ? rules.lastPusher : rules.state;

  it("reach the gate with who pushed last, asked only when approvals are needed", async () => {
    const asked: string[] = [];
    const lastPusher = (pr: PullRequest) => Promise.resolve((asked.push(pr.headSha), alice));
    const wanted = ruled({});
    const input = await gate(wanted, undefined, { lastPusher }).read(run("build"));
    assert.equal(input.verdict, "green", "the checks themselves are judged on their own");
    const sources = wanted.leftToHost;
    assert.deepEqual(input.hostRules, {
      ...{ state: "read", sources, hidden: null },
      lastPusher: { ok: true, value: alice },
      unsigned: null,
    });
    assert.deepEqual(asked, [HEAD]);
    const owners = ruled({ approvals: 0, codeOwners: true });
    await gate(owners, undefined, { lastPusher }).read();
    assert.equal(asked.length, 2, "a missing code owner is told after Hail's own push too");
    const queue = await gate(ruled({ approvals: 0, queue: true }), undefined, {
      lastPusher,
    }).read();
    assert.equal(pusher(queue), null);
    assert.equal(asked.length, 2);
  });

  it("bring the unsigned commits when a rule asks for signatures, for a bound account too", async () => {
    const asked: string[] = [];
    const unsignedCommits = (pr: PullRequest) =>
      Promise.resolve((asked.push(pr.headSha), ["1".repeat(40)]));
    const wanted = ruled({ approvals: 0, signed: true });
    const input = await gate(wanted, undefined, { unsignedCommits }).read();
    const unsigned = ({ hostRules: rules }: ChecksInput) =>
      rules.state === "read" ? rules.unsigned : rules.state;
    assert.deepEqual(unsigned(input), { ok: true, value: ["1".repeat(40)] });
    assert.deepEqual(decideRules(input), ["commits-not-signed", "refuse"]);
    const [source] = wanted.leftToHost ?? [];
    assert.ok(source);
    const bound = { ...wanted, leftToHost: [{ ...source, mayBypass: false }] };
    const kept = await gate(bound, undefined, { unsignedCommits }).read();
    assert.deepEqual(decideRules(kept), ["commits-not-signed", "refuse"]);
    assert.deepEqual(asked, [HEAD, HEAD]);
    const free = await gate(ruled({ approvals: 0 }), undefined, { unsignedCommits }).read();
    assert.equal(unsigned(free), null);
    assert.equal(asked.length, 2, "not asked for without such a rule");
  });

  it("say that nobody is known where the forge cannot tell, and nothing without rules", async () => {
    assert.equal(pusher(await gate(ruled({})).read()), null);
    const none = requires({ name: "build" });
    const answer = await gate({ ...none, conversations: false }).read();
    assert.deepEqual(answer.hostRules, NO_HOST_RULES);
    // Not known whether conversations must be resolved: that stays unknown, and is no "no".
    const { hostRules: unknown } = await gate(none).read();
    assert.equal("conversations" in unknown, false);
    assert.deepEqual((await gate(null).read()).hostRules, { state: "not-asked" });
  });

  it("are read and hold when the host's checks are switched off", async () => {
    const off = { use_branch_protection: false, allow_no_checks: true };
    const lastPusher = () => Promise.resolve(alice);
    const wanted = ruled({});
    const [source] = wanted.leftToHost ?? [];
    assert.ok(source);
    // Hail's account may bypass every rule below, so only the gate can hold the merge back.
    for (const mayBypass of [true, null]) {
      for (const [patch, expected] of [
        [{}, ["approvals-missing", "park"]],
        [{ terms: { ...terms, codeOwners: true } }, ["host-rules-bypass", "refuse"]],
        [{ rules: ["merge_queue"] }, ["host-rules-bypass", "refuse"]],
        [{ terms: { ...terms, signed: true } }, ["host-rules-bypass", "refuse"]],
      ] as const) {
        const answer = { ...wanted, leftToHost: [{ ...source, mayBypass, ...patch }] };
        const { read, asked } = gate(answer, off, { lastPusher });
        const input = await read();
        assert.deepEqual(asked, ["main"]);
        assert.equal(input.verdict, "green", "the required check `build` does not count");
        assert.deepEqual(decideRules(input), expected);
      }
    }
  });

  it("refuse a push nobody knows to be allowed, and leave it open in shadow mode alone", async () => {
    const answer = { ...requires(), pushUnknown: true } as const;
    const checks = { allow_no_checks: true };
    for (const [mode, open, decided] of [
      ["shadow", "leave-open", "pass"],
      ["live", "refuse", ["push-permission-unknown", "refuse"]],
      ["off", "refuse", ["push-permission-unknown", "refuse"]],
      [undefined, "refuse", ["push-permission-unknown", "refuse"]],
    ] as const) {
      const input = await gate(answer, checks, {}, mode).read();
      const { hostRules: rules } = input;
      assert.equal(rules.state === "read" && rules.pushUnknown, open, mode);
      assert.deepEqual(decideRules(input), decided, mode);
    }
  });

  it("refuse or wait when they cannot be read, also with the host's checks switched off", async () => {
    const off = { use_branch_protection: false, allow_no_checks: true };
    assert.deepEqual(decide(await gate(hidden(true), off).read()), ["required-unread", "refuse"]);
    const unknown = {
      ...requires(),
      unevaluated: [{ kind: "unknown", name: "new_rule" } as const],
    };
    assert.deepEqual(decide(await gate(unknown, off).read()), ["unknown-rule", "refuse"]);
    const failed = await gate(new HostError("forbidden", "refused"), off).read();
    assert.equal(failed.verdict, "unreadable");
    assert.equal(failed.hostRules.state, "unread");
    assert.deepEqual(decideRules(failed), ["unreadable", "wait"]);
    assert.deepEqual(decideRules(await gate(hidden(null), off).read()), [
      ...["required-unread", "refuse"],
    ]);
    assert.equal(decideRules(await gate(hidden(false), off).read()), "pass", "the host holds it");
    const later = new HostError("transient", "later");
    await assert.rejects(gate(later, off).read(), later);
  });
});
