import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeGateStep } from "../../../src/cli/compose/gateStep.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Db } from "../../../src/core/db.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type {
  CheckRun,
  ForgeRegistry,
  RequiredCheck,
  RequiredChecks,
  UnevaluatedRule,
} from "../../../src/forge/types.js";
import type { ChecksInput } from "../../../src/pipeline/gate/inputs.js";
import { checksGreen } from "../../../src/pipeline/gate/predicates.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { capabilities, pull } from "../../pipeline/consent/support.js";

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
function gate(answer: RequiredChecks | Error | null, checks: Raw = { allow_no_checks: true }) {
  const log = new MemoryLogger();
  const asked: string[] = [];
  const requiredFor = (_repo: unknown, branch: string): Promise<RequiredChecks | null> => {
    asked.push(branch);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  const forges = {
    defaultForgeId: "main",
    get: () => ({ capabilities: capabilities(), checks: answer === null ? {} : { requiredFor } }),
  } as unknown as ForgeRegistry;
  const config = parseConfig(minimal({ repos: { "octo-org/widgets": { checks } } }));
  const unasked = () => Promise.reject(new Error("no test here asks for it"));
  const step = composeGateStep({
    config,
    forges,
    db: {} as Db,
    clock: new FakeClock(),
    log,
    scans: { scans: unasked, runScans: unasked },
    runtimeConfig: { get: unasked },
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

  it("is not asked when the configuration says so, and not known where the host cannot tell", async () => {
    const off = gate(requires({ name: "build" }), {
      ...{ use_branch_protection: false, allow_no_checks: true },
    });
    assert.equal((await off.read()).verdict, "green");
    assert.deepEqual(off.asked, []);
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

  it("refuse a rule left to the host unless the account is bound by it", async () => {
    const left = (type: string, mayBypass: boolean | null): RequiredChecks => ({
      ...requires({ name: "build" }),
      leftToHost: [{ rules: [type], mayBypass, confirmable: true }],
    });
    for (const type of ["pull_request", "merge_queue", "required_deployments"]) {
      assert.equal(decide(await gate(left(type, false)).read(run("build"))), "pass");
      for (const mayBypass of [true, null]) {
        const { read } = gate(left(type, mayBypass));
        for (const runs of [[run("build")], []]) {
          const input = await read(...runs);
          assert.deepEqual(decide(input), ["host-rules-bypass", "refuse"]);
          assert.ok(notice(input).includes(`\`${type}\``));
          assert.match(notice(input), /off the bypass list of the ruleset/u);
          assert.match(
            notice(input),
            mayBypass === true ? /may be able to merge against them/u : /did not say/u,
          );
        }
        const red = await read(run("build", { conclusion: "failure" }));
        assert.equal(red.verdict, "red", "a failed check keeps its own way on");
      }
    }
  });

  it("say that a rule nobody can confirm is a limit of Hail, and do not advise the bypass list", async () => {
    const classic = { rules: ["2 approving reviews"], mayBypass: null, confirmable: false };
    const bound = { rules: ["pull_request"], mayBypass: false, confirmable: true };
    const { read } = gate({ ...requires({ name: "build" }), leftToHost: [bound, classic] });
    const input = await read(run("build"));
    assert.deepEqual(decide(input), ["host-rules-bypass", "refuse"]);
    assert.match(notice(input), /does not check yet: `2 approving reviews`\./u);
    assert.match(notice(input), /a limit of Hail, not a mistake in the setup/u);
    assert.doesNotMatch(notice(input), /bypass list|pull_request/u);
  });
});
