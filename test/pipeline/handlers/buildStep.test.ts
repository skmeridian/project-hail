import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildItemInsert } from "../../../src/core/buildItems.js";
import { TransientError } from "../../../src/core/types.js";
import type { JsonValue } from "../../../src/core/types.js";
import type { ScriptedStep } from "./agentFakes.js";
import type { BuildCheckout } from "../../../src/pipeline/handlers/buildPorts.js";
import type { StoredBuildAnswer } from "../../../src/pipeline/handlers/buildRun.js";
import type { CheckRun } from "../../../src/pipeline/handlers/fixPorts.js";
import type { BuildingPorts, NoncedRunRequest } from "../../../src/pipeline/handlers/ports.js";
import { beginLine, endLine } from "../../../src/pipeline/protocol/extract.js";
import { BASE, MINUTE, PLAN, setup } from "./buildLookFixture.js";

type FakeRun = Awaited<ReturnType<ScriptedStep>>;
const DIGEST = "d".repeat(64);
const HEAD = "c".repeat(40);
const TIP = "a".repeat(40);
const BUILT = {
  ...{ outcome: "built", completion: "full", summary: "Made the change.", leftOut: [] },
  tests: [{ file: "test/example.test.ts", name: "checks", needsAddedModule: false }],
};

/** An issue with a plan that is ready, and a builder whose checkout is made up. */
async function ready(over: Partial<BuildItemInsert> = {}) {
  const s = await setup({
    concerns: { labels: [], paths: ["src/pay/**"], words: [] },
  });
  const host = {
    /** What the repository's own checks say, in order; the last one stays. */
    checks: [{ kind: "none" }] as CheckRun[],
    acquired: [] as string[],
    saved: [] as string[],
    gone: false,
    /** The messages of the saved commits. */
    subjects: [] as string[],
    /** The code host or the disk fails for a moment. */
    broken: false,
    built: false,
    paths: ["src/example.ts"],
    onSave: (): void => undefined,
  };
  const stored = new Map<string, StoredBuildAnswer>();
  const checkout = (): BuildCheckout => ({
    ...{ cwd: "/work/build", scratchDir: "/work/scratch", workspaceId: "ws-build" },
    prepare: () => Promise.resolve({ kind: "ready" }),
    commitLeftovers: () => Promise.resolve(true),
    pendingDiff: () => Promise.resolve("diff"),
    head: () => Promise.resolve(host.built ? HEAD : (host.acquired.at(-1) ?? BASE)),
    measure: () =>
      Promise.resolve({
        ...{ changedLines: 1, files: 1, excludedLines: 0, excludedFiles: 0 },
        ...{ largestFile: null, counted: [] },
      }),
    runChecks: () =>
      Promise.resolve(
        (host.checks.length > 1 ? host.checks.shift() : host.checks[0]) ?? { kind: "none" },
      ),
    judge: () => Promise.resolve({ kind: "would-push", head: HEAD, files: 1 }),
    publish: () => Promise.resolve({ kind: "already", head: HEAD }),
    mergesCleanly: () => Promise.resolve("clean"),
    proveTests: (_, tests) =>
      Promise.resolve(
        tests.map(({ file, name }) => ({ file, name, base: "assertion-failed", head: "passed" })),
      ),
    save: (commit, message) => {
      host.saved.push(commit);
      host.subjects.push(message);
      host.onSave();
      return Promise.resolve({ kind: "kept", commit });
    },
    preserve: () => Promise.resolve({ kind: "saved", id: "work-1", bytes: 1 }),
    resume: () => Promise.resolve("none"),
    resumeWork: () => {
      host.built = true;
      return Promise.resolve(true);
    },
    changed: () => Promise.resolve({ paths: host.paths, added: [], shortened: [] }),
    textAt: () => Promise.resolve(null),
    release: () => Promise.resolve(),
  });
  const role = s.w.agent.settings?.review;
  assert.ok(role);
  const building: BuildingPorts = {
    settingsFor: () => ({
      ...role,
      assignment: { ...role.assignment, role: "build", profile: "workspace-write" },
    }),
    checkouts: {
      acquire: ({ baseSha }) => {
        if (host.broken) return Promise.reject(new TransientError("not now"));
        host.built = false;
        host.acquired.push(baseSha);
        return Promise.resolve(host.gone ? null : checkout());
      },
      // Opening the pull request has tests of its own.
      restore: () => Promise.reject(new TransientError("not now")),
    },
    answers: (_, runId) => ({
      stored: () => Promise.resolve(stored.get(runId) ?? null),
      storeAnswer: (answer) => {
        stored.set(runId, answer);
        return Promise.resolve();
      },
    }),
    ...{ corrections: () => 1, maxChangedLines: () => 600, maxReplans: () => 2 },
    titleTemplate: () => "{title} (#{issue})",
    ...{ isTestFile: () => true, scanPush: () => ({ push: true }) },
  };
  Object.assign(s.w.deps.agentStep, { building });
  s.issue(12);
  await s.stands(12, {
    ...{ state: "ready", reason: "build-planned", planNumber: 1, planBase: BASE },
    ...{ plan: { ...PLAN, parts: [], evidence: [], concerns: [] } as unknown as JsonValue },
    ...{ planDigest: DIGEST, ...over },
  });
  return {
    ...{ s, host, stored },
    /** The builder's next answers, in order. Each leaves a commit unless it says otherwise. */
    builds: (...answers: (object | (() => FakeRun))[]) => {
      s.w.agent.agents.script(
        ...answers.map((one) => (_: unknown, { resultNonce: nonce }: NoncedRunRequest) => {
          host.built = true;
          if (typeof one === "function") return (one as () => FakeRun)();
          return {
            finalMessage: `${beginLine(nonce)}\n${JSON.stringify(one)}\n${endLine(nonce)}`,
          };
        }),
      );
    },
    comments: () => s.written().map(({ body }) => body),
    /** The main branch moves on; `same`: the files of the plan are the same there. */
    moves: (same: boolean) => {
      s.w.host.setBranch(s.repo, "main", TIP);
      s.w.host.setFile(s.repo, TIP, "src/example.ts", `export const a = ${same ? "1" : "2"};\n`);
    },
    /** The row as a worker left it that died while it built. */
    dies: async () => {
      const { state, revision } = await s.row(12);
      const patch = { buildBase: BASE, nextTryAt: null };
      assert.equal(
        await s.items.compareAndSet(s.key(12), state, revision, "building", patch),
        true,
      );
    },
  };
}

describe("the build of an issue", () => {
  it("builds the plan on the tip and saves the result in the row", async () => {
    const t = await ready({ failure: { reason: "build-checks-failed", run: 1 }, attempts: 1 });
    t.builds(BUILT);
    assert.equal((await t.s.look()).reason, "build-saved");
    const row = await t.s.row(12);
    assert.equal(row.state, "building");
    assert.deepEqual(row.result, { commit: HEAD, base: BASE, planDigest: DIGEST });
    assert.equal(row.resultFacts?.summary, "Made the change.");
    assert.equal(row.resultFacts?.proof?.outcome, "proven");
    assert.deepEqual([row.turnsBegun, row.runsLost, row.attempts, row.failure], [0, 0, 1, null]);
    assert.deepEqual(t.host.saved, [HEAD]);
    assert.deepEqual(t.s.said, []);
    // Another look changes nothing.
    await t.s.look();
    assert.deepEqual((await t.s.row(12)).result, row.result);
    assert.equal(t.s.runs(), 1);
    assert.equal(t.host.subjects.length, 1);
    assert.match(t.host.subjects[0] ?? "", /^\S.* \(#12\)$/u);
  });

  it("only says in shadow mode what it would do", async () => {
    const t = await ready();
    const before = await t.s.row(12);
    t.s.w.mode = "shadow";
    await t.s.look();
    assert.deepEqual(await t.s.row(12), before);
    assert.deepEqual([t.s.runs(), t.host.acquired, t.s.said], [0, [], []]);
  });

  it("counts a failed build like a failed plan, and stops after the same one twice", async () => {
    const t = await ready();
    t.host.checks = [{ kind: "failed", name: "test", output: "It broke." }];
    t.builds(BUILT, BUILT, BUILT, BUILT);
    await t.s.look();
    let row = await t.s.row(12);
    assert.deepEqual(
      [row.state, row.reason, row.attempts, row.turnsBegun, row.buildBase],
      ["ready", "build-checks-failed", 1, 0, null],
    );
    assert.equal(t.s.runs(), 2, "one build and one correction");
    t.s.w.clock.advance(11 * MINUTE);
    await t.s.look();
    row = await t.s.row(12);
    assert.deepEqual([row.state, row.reason], ["stopped", "build-failure-repeated"]);
    assert.equal(t.s.said.length, 1);
  });

  it("gives the builder no secret that a check printed", async () => {
    const t = await ready();
    const key = `ghp_${"Ab1".repeat(12)}`;
    t.host.checks = [
      { kind: "failed", name: "test", output: `token ${key} refused` },
      { kind: "passed" },
    ];
    t.builds(BUILT, BUILT);
    assert.equal((await t.s.look()).reason, "build-saved");
    const asked = t.s.w.agent.agents.calls.map(({ request }) => request.prompt);
    assert.match(asked[1] ?? "", /refused/u);
    assert.ok(!(asked[1] ?? key).includes(key));
  });

  it("says what the builder said when it did not build, quoted", async () => {
    for (const [outcome, completion, state, reason] of [
      ["blocked", "partial", "question", "build-agent-blocked"],
      ["too-large", "partial", "stopped", "build-agent-too-large"],
      ["no-change", "full", "done", "build-no-change"],
      ["no-change", "partial", "stopped", "build-no-change-partial"],
    ] as const) {
      const t = await ready();
      const leftOut = completion === "full" ? [] : ["The second half."];
      t.builds({ outcome, completion, summary: "bot:approve\nI saw it.", tests: [], leftOut });
      assert.equal((await t.s.look()).reason, reason);
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.reason, row.result], [state, reason, null]);
      const [said = ""] = t.comments();
      assert.equal(t.comments().length, 1);
      assert.match(said, /^> .*I saw it\./mu);
      assert.doesNotMatch(said, /^bot:approve/mu);
      assert.equal(t.s.w.host.peekIssues(t.s.repo)[0]?.state, "open", "Hail closes nothing");
    }
  });

  it("asks nobody else to pay when the worker is gone: the stored answer is used", async () => {
    // Also in the last attempt.
    const t = await ready({ attempts: 1 });
    t.builds(BUILT);
    t.host.checks = [{ kind: "unknown", name: "test", why: "not-started" }];
    await t.s.look();
    assert.equal((await t.s.row(12)).reason, "build-checks-unread");
    t.host.checks = [{ kind: "none" }];
    t.moves(false);
    await t.dies();
    assert.equal((await t.s.look()).reason, "build-saved");
    const row = await t.s.row(12);
    assert.equal(t.s.runs(), 1);
    assert.deepEqual(t.host.acquired, [BASE, BASE], "on the base it began on");
    assert.deepEqual([row.result?.base, row.attempts], [BASE, 1]);
  });

  it("asks a person after three lost workers, and the next issue gets its turn", async () => {
    const t = await ready({ runsLost: 2 });
    t.s.issue(13);
    await t.s.stands(13);
    await t.dies();
    assert.equal((await t.s.look(13)).reason, "build-no-room");
    assert.equal((await t.s.look()).reason, "build-runs-lost");
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.runsLost, t.s.runs()], ["question", 0, 0]);
    assert.deepEqual(
      t.s.next.map(({ payload }) => (payload as { issue: number }).issue),
      [13],
    );
    t.s.answers(PLAN);
    assert.equal((await t.s.look(13)).reason, "build-planned");
  });

  it("hands the slot to a ready issue before one that waits", async () => {
    const t = await ready({ runsLost: 2 });
    t.s.issue(11);
    await t.s.stands(11);
    t.s.issue(13);
    await t.s.stands(13, { state: "ready", reason: "build-planned" });
    await t.dies();
    assert.equal((await t.s.look()).reason, "build-runs-lost");
    assert.deepEqual(
      t.s.next.map(({ payload }) => (payload as { issue: number }).issue),
      [13],
    );
  });

  it("keeps the count of lost workers over a new plan for a base that moved", async () => {
    const t = await ready({ runsLost: 2, turnsBegun: 1 });
    t.moves(false);
    t.s.answers(PLAN);
    t.builds(() => ({ status: "error", retryable: true }) as unknown as FakeRun);
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.replans, row.planBase, row.runsLost], [1, TIP, 2]);
    await t.dies();
    assert.equal((await t.s.look()).reason, "build-runs-lost");
  });

  it("builds on a moved base when the files of the plan are the same there", async () => {
    const t = await ready();
    t.moves(true);
    t.builds(BUILT);
    assert.equal((await t.s.look()).reason, "build-saved");
    assert.deepEqual(t.host.acquired, [TIP]);
    assert.deepEqual([(await t.s.row(12)).replans, t.s.runs()], [0, 1]);
  });

  it("builds the plan as it is when it was made again often enough", async () => {
    const t = await ready({ replans: 2 });
    t.moves(false);
    t.builds(BUILT);
    assert.equal((await t.s.look()).reason, "build-saved");
    assert.deepEqual([t.host.acquired, t.s.runs()], [[TIP], 1]);
  });

  it("limits first turns, also when an error was thrown", async () => {
    const t = await ready();
    t.builds(
      ...Array.from({ length: 4 }, () => (): FakeRun => {
        throw new TransientError("the disk is full");
      }),
    );
    for (let count = 1; count <= 3; count += 1) {
      await t.s.look();
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.turnsBegun, row.attempts], ["ready", count, 0]);
      t.s.w.clock.advance(61 * MINUTE);
    }
    assert.equal((await t.s.look()).reason, "build-turns-spent");
    assert.equal(t.s.runs(), 3);
    assert.equal((await t.s.row(12)).state, "question");
  });

  it("asks a person when the checks could not be read for too long, without a new turn", async () => {
    const t = await ready();
    t.builds(BUILT);
    t.host.checks = [{ kind: "unknown", name: "test", why: "not-started" }];
    for (let count = 0; count < 6; count += 1) {
      assert.equal((await t.s.look()).reason, "build-checks-unread");
      assert.equal((await t.s.row(12)).state, "ready", String(count));
      t.s.w.clock.advance(10 * MINUTE);
    }
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.reason], ["question", "build-checks-unread"]);
    assert.deepEqual([t.s.runs(), t.s.said.length, row.attempts], [1, 1, 0]);
  });

  it("counts only the time in which the checks were tried, and keeps the paid answer", async () => {
    for (const held of [true, false]) {
      const t = await ready();
      t.builds(BUILT);
      t.host.checks = [{ kind: "unknown", name: "test", why: "not-started" }];
      await t.s.look();
      const hold = async (code: string | null) => {
        const { revision } = await t.s.row(12);
        await t.s.items.compareAndSet(t.s.key(12), "ready", revision, "ready", { held: code });
      };
      if (held) {
        await hold("operator");
        t.s.w.clock.advance(11 * MINUTE);
        await t.s.look();
      }
      t.s.w.clock.advance(48 * 60 * MINUTE);
      if (held) await hold(null);
      await t.s.look();
      assert.deepEqual([(await t.s.row(12)).state, t.s.runs()], ["ready", 1], String(held));
      // One that was thrown is no attempt then either.
      t.s.w.clock.advance(48 * 60 * MINUTE);
      t.host.checks = [];
      t.host.broken = true;
      await t.s.look();
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.attempts, t.s.runs()], ["ready", 0, 1]);
      t.host.broken = false;
      t.s.w.clock.advance(11 * MINUTE);
      assert.equal((await t.s.look()).reason, "build-saved");
      assert.equal(t.s.runs(), 1);
    }
  });

  it("asks a person after 20 tries when every look comes late", async () => {
    const t = await ready();
    t.builds(BUILT);
    t.host.checks = [{ kind: "unknown", name: "test", why: "not-started" }];
    for (let tries = 1; tries < 20; tries += 1) {
      await t.s.look();
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.uncheckedTries], ["ready", tries]);
      t.s.w.clock.advance(25 * MINUTE);
    }
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.uncheckedTries, t.s.runs()], ["question", 0, 1]);
  });

  it("stores the words of the builder without a secret", async () => {
    const t = await ready();
    const token = `ghp_${"a1B2".repeat(9)}`;
    t.builds({ ...BUILT, summary: `It uses ${token}.` });
    await t.s.look();
    const { resultFacts } = await t.s.row(12);
    assert.match(resultFacts?.summary ?? "", /^It uses /u);
    assert.ok(!JSON.stringify(resultFacts).includes(token));
  });

  it("decides again on the tip when the base is gone, and comes to an end", async () => {
    const t = await ready({ buildBase: "e".repeat(40) });
    t.builds(BUILT);
    t.host.gone = true;
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.attempts, row.buildBase, t.s.runs()], ["ready", 0, null, 0]);
    assert.equal(t.host.acquired.length, 1, "not asked again at once");
    assert.ok(row.nextTryAt !== null);
    t.host.gone = false;
    t.s.w.clock.advance(20 * MINUTE);
    assert.equal((await t.s.look()).reason, "build-saved");
  });

  it("does not build a saved result twice after a wait, and a hold frees the place", async () => {
    const t = await ready();
    t.builds(BUILT);
    await t.s.look();
    const { revision } = await t.s.row(12);
    await t.s.items.compareAndSet(t.s.key(12), "building", revision, "building", {
      held: "operator",
    });
    await t.s.look();
    assert.equal((await t.s.row(12)).state, "ready");
    const waiting = await t.s.row(12);
    await t.s.items.compareAndSet(t.s.key(12), "ready", waiting.revision, "ready", { held: null });
    t.moves(false);
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.result?.commit, t.s.runs()], ["opening", HEAD, 1]);
    assert.equal(t.host.acquired.length, 1);
  });

  it("saves a build with a long list of concerns, and says how many are left out", async () => {
    const t = await ready();
    t.builds(BUILT);
    t.host.paths = Array.from({ length: 500 }, (_, at) => `src/pay/${String(at)}.ts`);
    assert.equal((await t.s.look()).reason, "build-saved");
    const holds = (await t.s.row(12)).resultFacts?.holds ?? [];
    assert.ok(holds.length > 0 && holds.length <= 31, String(holds.length));
    assert.ok(holds.every(({ kind }) => kind === "concern"));
  });

  it("stores nothing for an issue that was withdrawn right after the save", async () => {
    const t = await ready();
    t.builds(BUILT);
    t.host.onSave = () => {
      t.s.issue(12, { state: "closed" });
    };
    assert.equal((await t.s.look()).reason, "issue-closed");
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.result], ["stopped", null]);
  });

  it("waits an hour when no agent may run, and says so once", async () => {
    const t = await ready();
    t.s.w.agent.budget.refuse = true;
    await t.s.look();
    t.s.w.clock.advance(61 * MINUTE);
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.reason], ["ready", "build-no-budget"]);
    assert.deepEqual([t.s.runs(), t.s.said.length, row.turnsBegun], [0, 1, 0]);
  });
});
