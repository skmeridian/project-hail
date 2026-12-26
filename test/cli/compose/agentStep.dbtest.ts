// The whole review step as composition builds it: the real handler, the real
// executor starting a real child process, real git over a local repository, and
// Postgres. The code host and the job row are the in-memory fakes; the "agent"
// is a script, and no model is called.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { composeAgentStep } from "../../../src/cli/compose/agentStep.js";
import { parseConfig } from "../../../src/config/parse.js";
import { RunnersPausedError } from "../../../src/core/types.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import type { SqlParam } from "../../../src/core/db.js";
import type { WriteFence } from "../../../src/core/ownershipFence.js";
import { PgResourceStore } from "../../../src/core/resourcesPg.js";
import type { AgentStepPorts } from "../../../src/pipeline/handlers/ports.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { createResolveConflictHandler } from "../../../src/pipeline/handlers/resolveConflict.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { RUN_LOOK_MS, stoppableStep } from "../../../src/pipeline/handlers/runWatch.js";
import { createUpdateBranchHandler } from "../../../src/pipeline/handlers/updateBranch.js";
import { createStateStores } from "../../../src/pipeline/stores/index.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { SecretValueRegistry } from "../../../src/secrets/index.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { world } from "../../pipeline/handlers/support.js";
import type { World } from "../../pipeline/handlers/support.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import { makeOrigin, makeTempRoot, systemClock } from "../../workspace/support/harness.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const AGENT = fileURLToPath(new URL("./fixtures/fakeAgent.mjs", import.meta.url));
const KIND = "run.internal-review";
const PLANTED = "planted-value-nobody-may-see";
const TABLES =
  "agent_run, breaker, conflict_try, resource, step_budget, shadow_commit, usage_ledger, verdict";

/** Runs one named test with Node's own runner. */
const CLAIM_TEST = {
  ...{ files: ["**/*.test.mjs"], report: "junit" },
  run: [
    ...[process.execPath, "--test", "--test-reporter=junit"],
    ...["--test-reporter-destination={report}", "--test-name-pattern={name_pattern}", "{file}"],
  ],
};

/** What the fake agent saw, one entry per process. */
interface Seen {
  readonly mode: string;
  readonly pid: number;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly file: string | null;
}

describe("composeAgentStep", () => {
  let testDb: TestDb;
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  let record: string;
  let runNo = 0;
  let branchNo = 0;

  before(async () => {
    testDb = await openTestDb();
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
  });
  beforeEach(async () => {
    await testDb.db.query(`TRUNCATE ${TABLES}`);
    record = path.join(root.dir, `seen-${String((runNo += 1))}.jsonl`);
    await writeFile(record, "");
  });
  after(async () => {
    await testDb.close();
    await root.dispose();
  });

  const seen = async (): Promise<Seen[]> =>
    (await readFile(record, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Seen);
  const rows = async (sql: string): Promise<Record<string, unknown>[]> =>
    (await testDb.db.query<Record<string, unknown>>(sql)).rows;

  /** The composed ports for agents of the given modes, in order of preference. */
  const compose = async (
    w: World,
    modes: readonly string[],
    options: {
      readonly fence?: WriteFence;
      readonly budget?: number;
      /** The `budgets.limits` section, instead of `budget`. */
      readonly limits?: readonly Record<string, unknown>[];
      readonly log?: MemoryLogger;
      readonly timeout?: string;
      readonly fix?: boolean;
      readonly mode?: "live" | "shadow";
      /** What the adapter says about reading outside the checkout in a review. */
      readonly reads?: "yes";
      /** The `checks` section of the repository. */
      readonly checks?: Record<string, unknown>;
      readonly instructions?: { readonly file: string };
      /** The `sync` section of the repository. */
      readonly sync?: Record<string, unknown>;
      /** External reviewers that are agents; the first mode alone reviews then. */
      readonly reviewers?: Record<string, { agents: string[]; failover?: string[] }>;
    } = {},
  ): Promise<AgentStepPorts> => {
    const agents: Record<string, unknown> = {};
    for (const mode of modes) {
      const adapter = path.join(root.dir, `${mode}-${String(runNo)}.json`);
      // Node stands in for the CLI, so its version is the one that was tried.
      const inside = {
        ...{ enforcement: "sandboxed", reads_outside: "no" },
        refusal_tried_on: { platforms: [process.platform], from_version: "22.0" },
      };
      const spec = {
        command: process.execPath,
        version_args: ["--version"],
        prompt: { via: "stdin" },
        args: [[AGENT, mode, record]],
        profiles: {
          "read-only":
            options.reads === undefined
              ? inside
              : { enforcement: "sandboxed", reads_outside: "yes" },
          "workspace-write": inside,
        },
        auth: { api_key_env: ["EXAMPLE_AGENT_KEY"], "api-key": {} },
        output: { format: "text", final: { from: ["stdout"] } },
        failures: [
          { class: "usage-exhausted", pattern: "^usage limit reached", self_exited_only: true },
        ],
      };
      await writeFile(adapter, JSON.stringify(spec));
      agents[mode] = {
        type: "cli",
        adapter: path.basename(adapter),
        auth: { mode: "api-key", api_key_env: ["EXAMPLE_AGENT_KEY"] },
        timeout: options.timeout ?? "60s",
      };
    }
    const base = minimal();
    const config = parseConfig({
      ...base,
      agents,
      reviewers: Object.fromEntries(
        Object.entries(options.reviewers ?? {}).map(([id, one]) => [id, { type: "agent", ...one }]),
      ),
      repos: { "octo-org/widgets": { mode: options.mode ?? "live" } },
      defaults: {
        trust: { maintainers: [{ id: "1001", login: "alice" }] },
        roles: {
          review: {
            agents: modes.slice(0, 1),
            failover: options.reviewers === undefined ? modes.slice(1) : [],
          },
          ...(options.fix === true ? { fix: { agents: modes.slice(0, 1) } } : {}),
        },
        fix: { enabled: options.fix === true },
        external_review: { reviewers: Object.keys(options.reviewers ?? {}) },
        ...(options.checks === undefined ? {} : { checks: options.checks }),
        ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        ...(options.sync === undefined ? {} : { sync: options.sync }),
      },
      budgets: {
        limits:
          options.limits ??
          (options.budget === undefined
            ? []
            : [{ scope: "thread", window: "per_pr", unit: "tokens", limit: options.budget }]),
      },
    });
    const { forges } = w.deps;
    const fence = options.fence ?? unfenced("this test has no ownership lease");
    const { db } = testDb;
    return composeAgentStep({
      ...{ config, forges, db, fence, ...roots },
      configDir: root.dir,
      files: { readText: (file) => readFile(file, "utf8") },
      stores: createStateStores(db, forges, fence),
      tracker: new PgResourceStore({
        query: (text, values) => db.query(text, values as readonly SqlParam[]),
      }),
      clock: systemClock,
      log: options.log ?? new MemoryLogger(),
      metrics: { inc: () => undefined },
      hostname: "host-a",
      platform: process.platform,
      env: {
        ...process.env,
        EXAMPLE_AGENT_KEY: "the-agents-own-key",
        HAIL_DATABASE_URL: PLANTED,
        HAIL_APP_KEY: PLANTED,
        GH_TOKEN: PLANTED,
        WIDGET_SETTING: PLANTED,
      },
      protect: () => undefined,
      registry: new SecretValueRegistry(),
    });
  };

  /** A world whose pull request head is a real commit in the origin. */
  const realWorld = async (): Promise<World> => {
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    // Named after the branch: equal commits of the same second would have the same id, and one review.
    const head = await origin.commit(branch, { "src/widget.ts": "const widget = 1;\n" }, branch);
    return world({ head: { branch, sha: head, cloneUrl: origin.url } });
  };
  const review = (w: World, ports: AgentStepPorts) =>
    createReviewHandler({ ...w.deps, agentStep: ports })(w.context(KIND));
  const assertNothingLeft = async (): Promise<void> => {
    assert.deepEqual(
      await rows(
        "SELECT kind, locator FROM resource WHERE state <> 'released' AND kind <> 'transcript'",
      ),
      [],
    );
    assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
    assert.deepEqual(await readdir(path.join(roots.hostRoot, "runs")), []);
  };

  it("runs a real child on the real head and records its verdict, usage and run", async () => {
    const w = await realWorld();
    const outcome = await review(w, await compose(w, ["review"]));
    assert.equal(outcome.reason, "review-changes");

    const [agent, ...more] = await seen();
    assert.equal(more.length, 0);
    assert.equal(agent?.file, "const widget = 1;\n", "the checkout holds the pull request's head");
    assert.notEqual(agent.pid, process.pid);

    const [verdict] = await rows("SELECT head_sha, verdict, runner FROM verdict");
    assert.deepEqual(verdict, { head_sha: w.head(), verdict: "changes", runner: "review" });
    const [run] = await rows("SELECT state, exit_code::int, pid::int, failure FROM agent_run");
    assert.deepEqual(run, { state: "exited", exit_code: 0, pid: agent.pid, failure: null });
    const [usage] = await rows("SELECT state FROM usage_ledger");
    assert.equal(usage?.["state"], "settled");
    assert.match(w.posted()[0] ?? "", /The widget is not closed/u);
    await assertNothingLeft();
  });

  it("gives an agent the repository's own rules from the base branch when they are set", async () => {
    const w = await realWorld();
    const pull = await w.host.prs.get(w.pr);
    const base = (await w.host.repo.branchHead(pull.ref.repo, pull.baseBranch)) ?? "";
    w.host.setFile(pull.ref.repo, base, "AGENTS.md", "Name every widget in lower case.");
    const given = async (instructions?: { readonly file: string }) => {
      const set = instructions === undefined ? {} : { instructions };
      return (await compose(w, ["review"], set)).instructionsFor(pull);
    };
    const { overlay } = await given({ file: "AGENTS.md" });
    assert.equal(overlay?.text, "Name every widget in lower case.");
    assert.deepEqual(overlay.source, { kind: "base-branch", sha: base });
    assert.equal((await given()).overlay, undefined);
  });

  it("keeps the log of the run where its row says, and in the ledger", async () => {
    const w = await realWorld();
    await review(w, await compose(w, ["review"]));
    const [run] = await rows("SELECT id, job_id, transcript_path FROM agent_run");
    const file = String(run?.["transcript_path"]);
    assert.equal(path.dirname(path.dirname(file)), path.join(roots.hostRoot, "transcripts"));
    const text = await readFile(file, "utf8");
    assert.match(
      text,
      new RegExp(
        `# hail transcript run=${String(run?.["id"])} job=${String(run?.["job_id"])} .*role=review .*disk_free=[0-9.]+[KMGT]iB mem_free=[0-9.]+[KMGT]iB`,
        "u",
      ),
    );
    assert.match(text, /# end ok=true failure=none exit=0 ended=exited/u);
    assert.deepEqual(await rows("SELECT locator, state FROM resource WHERE kind = 'transcript'"), [
      { locator: file, state: "active" },
    ]);
  });

  it("gives the agent its own key and nothing else of the host's environment", async () => {
    const w = await realWorld();
    await review(w, await compose(w, ["review"]));
    const [agent] = await seen();
    assert.ok(agent !== undefined);
    assert.equal(agent.env["EXAMPLE_AGENT_KEY"], "the-agents-own-key");
    assert.ok(!JSON.stringify(agent.env).includes(PLANTED));
    for (const name of ["HAIL_DATABASE_URL", "HAIL_APP_KEY", "GH_TOKEN", "WIDGET_SETTING"]) {
      assert.ok(!(name in agent.env), `${name} reached the agent`);
    }
    assert.ok(path.resolve(agent.env["HOME"] ?? "/").includes("work"), "its home is the job's own");
    assert.equal(w.host.callsTo("identity.pushCredentials").length, 0);
  });

  it("writes nothing to the code host in shadow mode, and still records the review", async () => {
    const w = await realWorld();
    w.harness.mode = "shadow";
    await review(w, await compose(w, ["review"]));
    assert.equal((await seen()).length, 1);
    assert.deepEqual(w.posted(), []);
    const [verdict] = await rows("SELECT verdict, shadow FROM verdict");
    assert.deepEqual(verdict, { verdict: "changes", shadow: true });
    await assertNothingLeft();
  });

  it("pauses an exhausted runner, fails over, and pauses the role when none is left", async () => {
    const w = await realWorld();
    const ports = await compose(w, ["exhausted", "review"]);
    assert.equal((await review(w, ports)).reason, "review-changes");
    assert.deepEqual(
      (await seen()).map((agent) => agent.mode),
      ["exhausted", "review"],
    );
    const [breaker] = await rows("SELECT scope_id, reason, until FROM breaker");
    assert.equal(breaker?.["scope_id"], "exhausted");
    assert.ok(breaker["until"] instanceof Date, "the pause ends by itself: nothing probes it");

    await testDb.db.query("TRUNCATE verdict, breaker");
    const alone = await compose(w, ["exhausted"]);
    await assert.rejects(review(w, alone), RunnersPausedError);
    await assertNothingLeft();
  });

  it("kills a run at its agent's own limit and leaves nothing running", async () => {
    const w = await realWorld();
    const outcome = await review(w, await compose(w, ["hang"], { timeout: "2s" }));
    assert.equal(outcome.reason, "review-unusable-retry");
    const [agent] = await seen();
    assert.ok(agent !== undefined);
    assert.throws(() => process.kill(agent.pid, 0), /ESRCH/u);
    const [run] = await rows("SELECT state FROM agent_run");
    assert.equal(run?.["state"], "killed");
    await assertNothingLeft();
  });

  it("kills a running agent when the label is taken off, and keeps nothing of the run", async () => {
    const w = await realWorld();
    const step = stoppableStep(createReviewHandler)({
      ...w.deps,
      agentStep: await compose(w, ["hang"]),
    });
    const ended = Promise.resolve(step(w.context(KIND)));
    while ((await seen()).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    w.revokeConsent();
    await w.harness.store.enqueue(w.harness.jobFor("pr.unlabeled", w.pr));
    // Two looks: a label may be back at the second one.
    const looks = setInterval(() => {
      w.clock.advance(RUN_LOOK_MS);
    }, 200);
    assert.equal((await ended).reason, "no-consent");
    clearInterval(looks);
    const [agent] = await seen();
    assert.ok(agent !== undefined);
    assert.throws(() => process.kill(agent.pid, 0), /ESRCH/u);
    assert.deepEqual(await rows("SELECT state, ended FROM agent_run"), [
      { state: "killed", ended: "stopped" },
    ]);
    assert.deepEqual(await rows("SELECT state FROM usage_ledger"), [{ state: "settled" }]);
    assert.deepEqual(await rows("SELECT head_sha FROM verdict"), []);
    assert.deepEqual(w.posted(), []);
    await assertNothingLeft();
  });

  it("starts nothing when the budget is too small or the ownership fence refuses", async () => {
    const small = await realWorld();
    const stopped = await review(small, await compose(small, ["review"], { budget: 10 }));
    assert.match(stopped.reason ?? "", /budget/u);

    const w = await realWorld();
    const fence: WriteFence = () => Promise.reject(new Error("not the owner"));
    await assert.rejects(review(w, await compose(w, ["review"], { fence })), /not the owner/u);
    assert.deepEqual(await seen(), []);
    assert.deepEqual(await rows("SELECT run_id FROM usage_ledger"), []);
  });

  it("pauses everything once when the global budget is used up, and goes on after the reset", async () => {
    const limits = [{ scope: "global", window: "per_day", unit: "agent_runs", limit: 1 }];
    const log = new MemoryLogger();
    const w = await realWorld();
    const ports = await compose(w, ["review"], { limits, log });
    assert.equal((await review(w, ports)).reason, "review-changes");

    const others = [await realWorld(), await realWorld(), await realWorld()];
    const waits = await Promise.allSettled(others.map((other) => review(other, ports)));
    for (const wait of waits) {
      assert.ok(wait.status === "rejected" && wait.reason instanceof RunnersPausedError);
      assert.equal(wait.reason.untilReset, true);
      assert.ok(wait.reason.retryAt !== undefined && wait.reason.retryAt > new Date());
    }
    assert.ok(others.every((other) => other.posted().length === 0));
    assert.equal((await seen()).length, 1, "no other agent was started");
    const open = await rows(
      "SELECT scope, scope_id, reason, until IS NOT NULL AS ends FROM breaker",
    );
    assert.deepEqual(open, [{ scope: "global", scope_id: "", reason: "budget", ends: true }]);
    assert.equal(log.events.filter(({ name }) => name === "breaker.opened").length, 1);

    // The next day: yesterday's spend and the pause are behind, also for the handler's own clock.
    await testDb.db.query("UPDATE breaker SET opened_at = '2025-01-01', until = '2025-01-02'");
    await testDb.db.query("TRUNCATE usage_ledger, verdict");
    const [next] = others;
    assert.ok(next);
    assert.equal((await review(next, ports)).reason, "review-changes");
    await assertNothingLeft();
  });

  it("gives an exhausted external agent only the stand-ins of its own reviewer", async () => {
    const w = await realWorld();
    const actionWith = async (failover: string[]): Promise<unknown> => {
      const log = new MemoryLogger();
      const reviewers = {
        one: { agents: ["exhausted"], failover },
        two: { agents: ["hang"], failover: ["pass"] },
      };
      const ports = await compose(w, ["review", "exhausted", "hang", "pass"], { reviewers, log });
      const subject = { threadKey: "octo-org/widgets#7", role: "external", runner: "exhausted" };
      const event = { kind: "provider", runner: "exhausted", reason: "usage-exhausted" } as const;
      await ports.onExhaustion(event, subject);
      await testDb.db.query("TRUNCATE breaker");
      return log.events.find(({ name }) => name === "breaker.opened")?.fields["action"];
    };
    assert.equal(await actionWith(["review"]), "failover");
    assert.equal(await actionWith([]), "pause", "the other reviewer's agents do not count");
  });

  it("knows the size of an external agent's run when a budget is nearly used up", async () => {
    const w = await realWorld();
    const pausesAll = async (agents: string[]): Promise<boolean> => {
      const ports = await compose(w, ["review", "pass"], { reviewers: { one: { agents } } });
      const limit = {
        scope: "runner",
        scopeId: "pass",
        unit: "tokens",
        limit: 1e9,
        softRatio: 0.8,
        window: { kind: "per_day" },
      } as const;
      const resetsAt = new Date(Date.now() + 60_000);
      const status = { limit, used: 1, level: "exhausted", resetsAt } as const;
      const subject = { threadKey: "octo-org/widgets#7", role: "external", runner: "pass" };
      const paused = await ports.onExhaustion({ kind: "budget", status }, subject);
      await testDb.db.query("TRUNCATE breaker");
      return paused;
    };
    assert.equal(await pausesAll(["pass"]), false, "a smaller run still fits");
    assert.equal(await pausesAll(["review"]), true, "nobody else uses this agent");
  });

  /** Runs the fixer on a head with one finding against it, in shadow mode. */
  const fix = async (w: World, mode: string, checks: Record<string, unknown> = {}) => {
    w.harness.mode = "shadow";
    const ports = await compose(w, [mode], { fix: true, mode: "shadow", checks });
    const finding: Finding = {
      ...{ id: "F1", severity: "MAJOR" as const, title: "The widget is not closed" },
      ...{ body: "Close it.", file: "src/widget.ts", line: 1 },
    };
    await ports.verdicts.record({
      ...{ threadKey: "octo-org/widgets#7", headSha: w.head(), source: "internal" },
      ...{
        verdict: "changes",
        cycle: 1,
        runner: "review",
        detail: { ...verdictDetail("A problem.", [finding], false), ...ON_MAIN },
      },
    });
    return createFixHandler({ ...w.deps, agentStep: ports })(w.context("run.fixer"));
  };
  const remoteHead = (w: World): Promise<string> =>
    root.git.text(["rev-parse", `refs/heads/${w.pull().headBranch}`], { cwd: origin.url });

  it("makes a fix in shadow mode with a real child and real git, and pushes nothing", async () => {
    const w = await realWorld();
    const head = w.head();
    const outcome = await fix(w, "fix");
    assert.equal(outcome.reason, "fix-shadowed", JSON.stringify(outcome));
    assert.equal((await seen())[0]?.file, "const widget = 1;\n");
    assert.equal(await remoteHead(w), head, "the remote branch did not move");
    assert.equal(w.host.callsTo("identity.pushCredentials").length, 0);
    assert.deepEqual(w.posted(), []);
    const kept = await rows("SELECT parent_sha, remote_sha, shadow FROM shadow_commit");
    assert.deepEqual(kept, [{ parent_sha: head, remote_sha: head, shadow: true }]);
    await assertNothingLeft();
  });

  it("reviews the fix it made in shadow mode, from the stored commit", async () => {
    const w = await realWorld();
    const job = (await fix(w, "fix")).followUps?.[0];
    assert.ok(job);
    const [kept] = await rows("SELECT head_sha FROM shadow_commit");
    const ports = await compose(w, ["review"], { fix: true, mode: "shadow" });
    const handler = createReviewHandler({ ...w.deps, agentStep: ports });
    const outcome = await handler(w.context(job.kind, job.payload));
    assert.equal(outcome.reason, "shadow-review-changes", JSON.stringify(outcome));
    const at = "SELECT head_sha, shadow FROM verdict WHERE source = 'internal-unpushed'";
    assert.deepEqual(await rows(at), [{ head_sha: kept?.["head_sha"], shadow: true }]);
    assert.deepEqual(w.posted(), []);

    // The next fix starts from that commit, is stored in turn, and is reviewed in turn.
    const again = outcome.followUps?.[0];
    assert.ok(again?.kind === "run.fixer");
    const fixer = await compose(w, ["fix"], { fix: true, mode: "shadow" });
    const second = await createFixHandler({ ...w.deps, agentStep: fixer })(
      w.context(again.kind, again.payload),
    );
    assert.equal(second.reason, "fix-shadowed", JSON.stringify(second));
    assert.equal(
      (await seen()).at(-1)?.file,
      "const widget = 2;\n",
      "the first fix is in the tree",
    );
    const chain = await rows(
      "SELECT parent_sha, remote_sha FROM shadow_commit ORDER BY created_at",
    );
    assert.deepEqual(chain, [
      { parent_sha: w.head(), remote_sha: w.head() },
      { parent_sha: kept?.["head_sha"], remote_sha: w.head() },
    ]);
    const last = second.followUps?.[0];
    assert.ok(last);
    const end = await handler(w.context(last.kind, last.payload));
    assert.equal(end.reason, "shadow-review-changes");
    assert.equal((await seen()).at(-1)?.file, "const widget = 3;\n");
    assert.equal(await remoteHead(w), w.head(), "the remote branch did not move");
    assert.equal(w.host.callsTo("identity.pushCredentials").length, 0);
    await assertNothingLeft();
  });

  it("verifies a claim by running its test when `checks.claim_tests` is set, and only then", async () => {
    for (const [configured, verified] of [
      [true, 1],
      [false, 0],
    ] as const) {
      const w = await realWorld();
      const outcome = await fix(w, "fix-tested", configured ? { claim_tests: [CLAIM_TEST] } : {});
      assert.equal(outcome.reason, "fix-shadowed", JSON.stringify(outcome));
      const claims = w.log.events.find((event) => event.name === "fix.claims");
      assert.equal(claims?.fields["verified"], verified);
      assert.equal(claims.fields["refuted"], 0);
      await assertNothingLeft();
    }
  });

  it("runs `checks.commands` before the push; a failure goes back to the fixer until the limit", async () => {
    /** Fails unless the widget has this value, or the one it had before any fix. */
    const wants = (name: string, value: string) => {
      const code = `process.exit(/= (1|${value});/.test(require("fs").readFileSync("src/widget.ts", "utf8")) ? 0 : 1)`;
      return { name, run: [process.execPath, "-e", code] };
    };
    const checksOf = (w: World) =>
      w.log.events
        .filter(({ name }) => name === "fix.checks")
        .map(({ fields }) => fields["command"] ?? fields["outcome"]);
    const good = await realWorld();
    const pushed = await fix(good, "fix", { commands: [wants("lint", "3")] });
    assert.equal(pushed.reason, "fix-shadowed", JSON.stringify(pushed));
    assert.deepEqual(checksOf(good), ["lint", "passed"], "corrected in the second round");

    const bad = await realWorld();
    let rounds = 0;
    bad.harness.governor = () =>
      (rounds += 1) <= 2
        ? { action: "continue" }
        : { action: "stop", reason: "max-fix-rounds", detail: "2 rounds were used." };
    const outcome = await fix(bad, "fix", { commands: [wants("lint", "9")] });
    assert.deepEqual(checksOf(bad), ["lint", "lint"]);
    const notices = (outcome.followUps ?? []).filter((job) => job.kind === "run.notice");
    assert.equal(notices.length, 1);
    assert.match(JSON.stringify(notices[0]?.payload), /lint.*2 rounds were used/u);
    assert.ok(!bad.log.events.some(({ name }) => name === "fix.push"));
    await assertNothingLeft();
  });

  it("refuses a fix that edits what the test command runs", async () => {
    const w = await realWorld();
    const outcome = await fix(w, "fix-script");
    const notices = (outcome.followUps ?? []).filter((job) => job.kind === "run.notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.payload["reason"], "push-refused");
    assert.match(JSON.stringify(notices[0]?.payload), /harness-changed/u);
    assert.equal(await remoteHead(w), w.head());
    await assertNothingLeft();
  });

  it("gives the fixer the failing required checks of the pull request's own code host", async () => {
    const w = await realWorld();
    w.harness.mode = "shadow";
    const ports = await compose(w, ["fix"], { fix: true, mode: "shadow" });
    const settings = ports.fixSettingsFor(w.pr.repo);
    assert.ok(settings !== null);
    assert.deepEqual(await settings.failingChecks(w.pull()), []);
    w.host.setCheck(w.pr.repo, w.head(), {
      ...{ name: "unit", status: "completed", conclusion: "failure", required: true },
      sourceId: "app:4242",
    });
    assert.deepEqual(await settings.failingChecks(w.pull()), [{ name: "unit" }]);
  });

  it("does not start for a live repository with an agent that reads outside its checkout", async () => {
    const w = await realWorld();
    await assert.rejects(compose(w, ["review"], { reads: "yes" }), /can read files outside/u);
    await compose(w, ["review"], { reads: "yes", mode: "shadow" });
  });

  describe("a real conflict with the base branch, without a `resolve` role", () => {
    let file = "src/gadget.ts";
    /** Both sides added the file; the agent of `fix` runs in `mode`. */
    const updated = async (mode: string, checks: Record<string, unknown> = {}) => {
      const w = await realWorld();
      const head = await origin.commit(
        w.pull().headBranch,
        { [file]: "const ours = 1;\n" },
        "our gadget",
      );
      w.host.pushHead(w.pr, head);
      const theirs = `const theirs = ${String(runNo)};\n`;
      await origin.commit("main", { [file]: theirs }, "their gadget");
      w.host.setMergeability(w.pr, { conflicts: "conflicting", behindBase: true });
      w.governor.next = { action: "continue", conflictTry: { ordinal: 1, extension: null } };
      w.harness.mode = "shadow";
      const ports = await compose(w, [mode], {
        ...{ fix: true, mode: "shadow", checks },
        sync: { require_up_to_date: true },
      });
      const deps = { ...w.deps, agentStep: ports };
      const update = await createUpdateBranchHandler(deps)(w.context("run.update-branch"));
      const [job, ...others] = update.followUps ?? [];
      assert.deepEqual([job?.kind, others], ["run.resolve-conflict", []], JSON.stringify(update));
      assert.deepEqual(await seen(), [], "the update itself asks no agent");
      return { w, deps, ports, job, head };
    };
    const conflicting = async (mode: string, checks: Record<string, unknown> = {}) => {
      const { w, deps, ports, job, head } = await updated(mode, checks);
      const outcome = await createResolveConflictHandler(
        deps,
        ports.conflicts,
      )(w.context("run.resolve-conflict", job?.payload));
      assert.deepEqual(
        (await seen()).map((agent) => agent.mode),
        [mode],
        "the agent of `fix` stands in",
      );
      assert.equal((await rows("SELECT role FROM agent_run"))[0]?.["role"], "resolve");
      assert.equal((await rows("SELECT thread_key FROM conflict_try")).length, 1);
      assert.equal(await remoteHead(w), head, "the remote branch did not move");
      assert.equal(w.host.callsTo("identity.pushCredentials").length, 0);
      await assertNothingLeft();
      return { w, outcome };
    };

    it("is settled, checked, and not pushed in shadow mode", async () => {
      // Passes only on a merge that has both sides and no marker.
      const code = `const t = require("fs").readFileSync("${file}", "utf8"); process.exit(/ours/.test(t) && /theirs/.test(t) && !/<<</.test(t) ? 0 : 1)`;
      const { w, outcome } = await conflicting("settle", {
        commands: [{ name: "both", run: [process.execPath, "-e", code] }],
      });
      assert.equal(outcome.reason, "update-shadowed", JSON.stringify(outcome));
      const ran = w.log.events.find(({ name }) => name === "resolve.checks");
      assert.equal(ran?.fields["outcome"], "passed");
    });

    it("goes to a person, and to no agent, when a known lockfile is in it", async () => {
      file = "pnpm-lock.yaml";
      try {
        const { w, deps, ports, job } = await updated("settle");
        const handle = createResolveConflictHandler(deps, ports.conflicts);
        const outcome = await handle(w.context("run.resolve-conflict", job?.payload));
        assert.deepEqual(
          (outcome.followUps ?? []).map(({ kind, payload }) => [kind, payload["reason"]]),
          [["run.notice", "lockfile"]],
        );
        assert.deepEqual(await seen(), []);
        await assertNothingLeft();
      } finally {
        file = "src/gadget.ts";
      }
    });

    it("needs no agent when only a lockfile is in it that the operator's command rebuilds", async () => {
      const w = await realWorld();
      const lock = "pnpm-lock.yaml";
      const head = await origin.commit(w.pull().headBranch, { [lock]: "ours: 1\n" }, "our lock");
      w.host.pushHead(w.pr, head);
      await origin.commit("main", { [lock]: `theirs: ${String(runNo)}\n` }, "their lock");
      w.host.setMergeability(w.pr, { conflicts: "conflicting", behindBase: true });
      w.harness.mode = "shadow";
      // Starts from the base's version, and must not see a credential of the worker.
      const code = `const fs = require("fs"); const env = JSON.stringify(process.env);
        if (env.includes(${JSON.stringify(PLANTED)}) || !fs.readFileSync("${lock}", "utf8").startsWith("theirs")) process.exit(1);
        fs.writeFileSync("${lock}", "rebuilt: 1\\n"); fs.writeFileSync("left.txt", "x");`;
      const regenerate = [process.execPath, "-e", code];
      const log = new MemoryLogger();
      const ports = await compose(w, ["settle"], {
        ...{ fix: true, mode: "shadow", log },
        sync: { require_up_to_date: true, lockfiles: [{ path: lock, regenerate }] },
      });
      const deps = { ...w.deps, agentStep: ports };
      const update = await createUpdateBranchHandler(deps)(w.context("run.update-branch"));
      assert.equal(update.reason, "update-shadowed", JSON.stringify(update));
      assert.deepEqual(await seen(), []);
      const rebuilt = log.events.find(({ name }) => name === "lockfile.rebuild")?.fields;
      assert.deepEqual([rebuilt?.["result"], rebuilt?.["other_files"]], ["rebuilt", 1]);
      assert.equal(await remoteHead(w), head, "the remote branch did not move");
      await assertNothingLeft();
    });

    it("is one notice over both steps when it stays open", async () => {
      const { outcome } = await conflicting("leave");
      assert.deepEqual(
        (outcome.followUps ?? []).map(({ kind, payload }) => [kind, payload["reason"]]),
        [["run.notice", "undecided"]],
      );
    });
  });

  it("refuses the fix role and branch updates for a repository that is not in shadow mode", async () => {
    const w = await realWorld();
    const live = await compose(w, ["review"], { fix: true });
    assert.throws(() => live.fixSettingsFor(w.pr.repo), /not in shadow mode/u);
    assert.equal(live.fixUnsupported(w.pr.repo), true, "the fix step stops before it gets there");
    // The answer is the write guard's as it is now, not what the configuration said at start.
    w.harness.mode = "shadow";
    assert.equal(live.fixUnsupported(w.pr.repo), false);
    w.harness.mode = "live";
    const request = {
      ...{ pull: w.pull(), headSha: w.head(), threadKey: "octo-org/widgets#7", jobId: "1" },
      ...{ profile: "workspace-write" as const, signal: new AbortController().signal },
    };
    await assert.rejects(live.fixCheckouts.acquire(request), /not in shadow mode/u);
    await assert.rejects(live.sync.acquire(request), /not in shadow mode/u);
    await assert.rejects(live.conflicts.acquire(request), /not in shadow mode/u);
    const none = await compose(w, ["review"]);
    assert.equal(none.fixSettingsFor(w.pr.repo), null, "a repository that wants no fixer");
    assert.equal(none.fixUnsupported(w.pr.repo), false, "its findings go to a person, as before");
    assert.equal(live.fixSettingsFor({ ...w.pr.repo, slug: "octo-org/unknown" }), null);
  });
});
