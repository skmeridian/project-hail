import assert from "node:assert/strict";
import { test } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import { TransientError } from "../../../src/core/types.js";
import type { JsonObject } from "../../../src/core/types.js";
import { NAMING_MS } from "../../../src/pipeline/handlers/conflictNames.js";
import {
  authorsOf,
  FIX_AUTHOR_EFFECT,
  RESOLVE_PUSH_EFFECT,
  startOfOwnPush,
  UPDATE_PUSH_EFFECT,
} from "../../../src/pipeline/handlers/fixAuthor.js";
import type { CheckRun, FixPushOutcome } from "../../../src/pipeline/handlers/fixPorts.js";
import { headAuthors } from "../../../src/pipeline/handlers/headAuthors.js";
import { PUSH_NOT_SENT } from "../../../src/pipeline/handlers/pushLeave.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import {
  createResolveConflictHandler,
  RESOLVE_ENDED_EFFECT,
} from "../../../src/pipeline/handlers/resolveConflict.js";
import { stoppableStep } from "../../../src/pipeline/handlers/runWatch.js";
import type {
  ConcludedMerge,
  LaidOutConflict,
  ResolvePorts,
} from "../../../src/pipeline/handlers/syncPorts.js";
import { CLEAN_UPDATE_STEP } from "../../../src/pipeline/limits/roundSteps.js";
import { answer, checkedSend, fails } from "./agentFakes.js";
import type { ScriptedStep } from "./agentFakes.js";
import { followUpKinds, notices, THREAD, world } from "./support.js";
import type { World, WorldOptions } from "./support.js";

const BASE = "b".repeat(40);
const CLEAN = "e".repeat(40);
const RESOLVED = "f".repeat(40);
const FILE = { path: "src/widgets/a.ts" };
const TRY = { ordinal: 1, extension: null };
const settled = answer(() => ({ resolved: true, summary: "kept both", files: [] }));

/** The checkout of a conflict and the count of the tries, on top of the world's own sync fake. */
class FakeResolve implements ResolvePorts {
  readonly counted: { readonly was: string; readonly [key: string]: unknown }[] = [];
  readonly released: unknown[] = [];
  configured = true;
  conflict: LaidOutConflict = {
    files: [{ ...FILE, text: "both sides\n" }],
    lockfiles: [],
    withoutCommand: [],
    account: ["CONFLICT (content)"],
  };
  concluded: ConcludedMerge = { kind: "merged", head: RESOLVED, untouched: [] };
  pushOutcome: FixPushOutcome | null = null;
  /** What keeping the settled conflict answers. */
  kept: "kept" | "too-large" | "failed" = "kept";
  /** What the checks answer. A function runs while they do. */
  checks: CheckRun | (() => CheckRun) = { kind: "none" };

  constructor(private readonly w: World) {}

  readonly tries: ResolvePorts["tries"] = {
    list: () => Promise.resolve([]),
    started: (attempt) => this.count("started", attempt),
    settled: (merge) => this.count("settled", merge),
    returned: (merge) => this.count("returned", merge),
  };
  private count(was: string, about: object): Promise<void> {
    this.counted.push({ was, ...about });
    return Promise.resolve();
  }

  resolverFor(): ReturnType<ResolvePorts["resolverFor"]> {
    const fix = this.w.agent.fixSettings?.fix;
    if (!this.configured || fix === undefined) return null;
    const assignment = { ...fix.assignment, role: "resolve" };
    const role = { ...fix, assignment, template: "# Role: conflict resolver" };
    return { role, isProtected: (path) => path.startsWith("protected/") };
  }

  async acquire(request: Parameters<ResolvePorts["acquire"]>[0]) {
    const { sync } = this.w;
    const inner = await sync.acquire(request);
    if ("movedTo" in inner) return inner;
    let made: string | null = null;
    return {
      ...inner,
      ...{ cwd: "/work/sync", scratchDir: "/work/scratch", workspaceId: "ws-1" },
      openConflict: () => Promise.resolve(this.conflict),
      conclude: () => {
        sync.calls.push("conclude");
        if (this.concluded.kind === "merged") made = this.concluded.head;
        return Promise.resolve(this.concluded);
      },
      keepSettled: () => {
        sync.calls.push("keepSettled");
        return Promise.resolve(this.kept);
      },
      runChecks: (commit: string) => {
        sync.calls.push(`runChecks:${commit}`);
        return Promise.resolve(typeof this.checks === "function" ? this.checks() : this.checks);
      },
      push: async (mode: "send" | "dry-run"): Promise<FixPushOutcome> => {
        if (made === null) return inner.push(mode);
        await checkedSend(mode, () => sync.duringInspect());
        sync.calls.push(`push:${mode}`);
        await sync.duringPush();
        if (this.pushOutcome !== null) return Promise.resolve(this.pushOutcome);
        const pushed = { head: made, files: 1 };
        if (mode === "dry-run") return Promise.resolve({ kind: "would-push", ...pushed });
        sync.onPushed(made);
        return Promise.resolve({ kind: "pushed", ...pushed });
      },
      release: (options?: object) => {
        this.released.push(options);
        return inner.release();
      },
    };
  }
}

/** A world whose pull request conflicts with its base. */
function conflicting(options: WorldOptions = {}) {
  const w = world(options);
  w.host.setMergeability(w.pr, { conflicts: "conflicting", behindBase: true });
  w.sync.merged = { kind: "conflict", baseSha: BASE };
  w.governor.next = { action: "continue", conflictTry: TRY };
  const ports = new FakeResolve(w);
  const handler = stoppableStep((kit) => createResolveConflictHandler(kit, ports))(w.deps);
  const run = (headSha = w.head(), more: JsonObject = {}): Promise<OutcomeWithFollowUps> =>
    handler(w.context("run.resolve-conflict", { headSha, ...more }));
  const pushes = (): string[] => w.sync.calls.filter((call) => call.startsWith("push"));
  const counted = (): string[] => ports.counted.map(({ was }) => was);
  const reasons = (outcome: OutcomeWithFollowUps) =>
    notices(outcome).map((payload) => JSON.stringify(payload));
  return { w, ports, run, pushes, counted, reasons };
}
type Scene = ReturnType<typeof conflicting>;

/** One notice with this reason; no agent ran, nothing was counted and nothing was pushed. */
function assertUntried(s: Scene, outcome: OutcomeWithFollowUps, reason: string): void {
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.match(s.reasons(outcome).join(), new RegExp(`"${reason}"`, "u"));
  // Either of them takes the pull request out of the merge line.
  const leaves = /"notice":"limit-reached"|"endedStep":"run\.(resolve-conflict|update-branch)"/u;
  assert.match(s.reasons(outcome).join(), leaves);
  assert.equal(s.w.agents.calls.length, 0);
  assert.deepEqual(s.counted(), []);
  assert.deepEqual(s.pushes(), []);
}

test("an agent settles the conflict, the host commits and pushes, and the new head is reviewed", async () => {
  const { w, ports, run } = conflicting();
  const from = w.head();
  w.agents.script((runner, request) => {
    assert.deepEqual(
      ports.counted.map(({ was }) => was),
      ["started"],
      "the try is counted before the model runs",
    );
    return settled(runner, request);
  });
  const outcome = await run();
  assert.equal(outcome.reason, "branch-updated");
  assert.equal(w.head(), RESOLVED);
  assert.deepEqual(w.sync.calls, [
    `acquire:${from}`,
    "mergeBase",
    "conclude",
    `runChecks:${RESOLVED}`,
    "push:send",
  ]);
  assert.deepEqual(
    outcome.followUps?.map((job) => [job.kind, job.payload]),
    [["run.internal-review", { headSha: RESOLVED }]],
  );
  assert.deepEqual(w.governor.questions, [
    {
      ...{ threadKey: THREAD, headSha: from, step: "update", baseSha: BASE },
      ...{ conflict: true, conflictFiles: [FILE] },
    },
  ]);
  const merge = { threadKey: THREAD, headSha: from, baseSha: BASE };
  assert.deepEqual(ports.counted, [
    { was: "started", ...merge, conflictTry: TRY, files: [FILE] },
    { was: "settled", ...merge, madeHead: RESOLVED },
  ]);
  // Not counted a second time, as an update the host made alone.
  assert.deepEqual(await w.steps.byHead(THREAD, CLEAN_UPDATE_STEP), {});
  assert.deepEqual(ports.released, [{}]);
  assert.equal(w.budget.settled.length, 1);
  const request = w.agents.calls[0]?.request;
  assert.deepEqual(
    [request?.role, request?.profile, request?.cwd, request?.workspaceId],
    ["resolve", "workspace-write", "/work/sync", "ws-1"],
  );
  // The agent is an author of the new head, in a record that is not an ordinary update's.
  assert.deepEqual(await authorsOf(agentStepDeps(w.deps), THREAD, RESOLVED), ["alpha"]);
  assert.equal(await startOfOwnPush(w.effects, THREAD, RESOLVED), from);
  const kinds = w.effects.all().map((row) => row.kind);
  assert.ok(kinds.includes(RESOLVE_PUSH_EFFECT) && !kinds.includes(UPDATE_PUSH_EFFECT));
});

test("a merge that is clean after all is an ordinary update without a model", async () => {
  const { w, run, counted } = conflicting();
  w.sync.merged = { kind: "merged", baseSha: BASE, head: CLEAN };
  assert.equal((await run()).reason, "branch-updated");
  assert.deepEqual(w.sync.calls.slice(-2), ["mergeBase", "push:send"], "the host's own merge");
  assert.equal(w.head(), CLEAN);
  assert.equal(w.agents.calls.length, 0);
  assert.deepEqual(
    w.governor.questions.map(({ conflict }) => conflict),
    [false],
  );
  assert.deepEqual(counted(), []);
  assert.deepEqual(await w.steps.byHead(THREAD, CLEAN_UPDATE_STEP), { [CLEAN]: 1 });
});

test("a conflict the code host does not show any more is left to the gate", async () => {
  const { w, run } = conflicting();
  w.host.setMergeability(w.pr, { conflicts: "none", behindBase: true });
  const outcome = await run();
  assert.equal(outcome.reason, "no-conflict");
  assert.deepEqual(followUpKinds(outcome), ["run.merge"]);
  assert.deepEqual(w.sync.calls, []);
});

test("a conflict that git met is settled although the code host shows none", async () => {
  const met = { conflictMet: true };
  const { w, run, pushes } = conflicting();
  w.host.setMergeability(w.pr, { conflicts: "none", behindBase: true });
  w.agents.script(settled);
  assert.equal((await run(undefined, met)).reason, "branch-updated");
  assert.equal(pushes().length, 1);

  const open = conflicting();
  open.w.host.setMergeability(open.w.pr, { conflicts: "none", behindBase: true });
  open.ports.configured = false;
  assertUntried(open, await open.run(undefined, met), "not-configured");
});

test("what no agent may or can settle is one notice before anything is spent", async (t) => {
  const file = { ...FILE, text: "x\n" };
  const conflict = (s: Scene, changed: Partial<LaidOutConflict>): void => {
    s.ports.conflict = {
      files: [file],
      lockfiles: [],
      withoutCommand: [],
      account: [],
      ...changed,
    };
  };
  const cases: readonly (readonly [string, string, (s: Scene) => void])[] = [
    [
      "the configuration leaves it to a person",
      "not-configured",
      (s) => {
        s.ports.configured = false;
      },
    ],
    [
      "the policy forbids updates",
      "not-configured",
      ({ w }) => {
        if (w.sync.settings) w.sync.settings = { ...w.sync.settings, policy: "require-human" };
      },
    ],
    [
      "a protected file",
      "conflict-protected",
      (s) => {
        conflict(s, { files: [file, { path: "protected/a.yml", text: "x\n" }] });
      },
    ],
    [
      "a lockfile nobody can make again",
      "lockfile",
      (s) => {
        conflict(s, { lockfiles: ["deps.lock"], withoutCommand: ["deps.lock"] });
      },
    ],
    [
      "a lockfile alone, whose regeneration failed",
      "lockfile",
      (s) => {
        conflict(s, { files: [], lockfiles: ["deps.lock"] });
      },
    ],
    [
      "a file that is not text",
      "not-text",
      (s) => {
        conflict(s, { files: [file, { path: "logo.bin", text: null }] });
      },
    ],
    [
      "the governor refuses",
      "update-limit",
      ({ w }) => {
        w.governor.next = { action: "stop", reason: "update-limit", detail: "Too many." };
      },
    ],
    [
      "the agent may read outside its checkout",
      "agent-reads-outside",
      ({ w }) => {
        w.agent.readingRefusal = "public";
      },
    ],
  ];
  for (const [name, reason, arrange] of cases) {
    await t.test(name, async () => {
      const s = conflicting();
      arrange(s);
      assertUntried(s, await s.run(), reason);
    });
  }
  await t.test("a fork", async () => {
    const s = conflicting({ headIsFork: true });
    assertUntried(s, await s.run(), "fork-head");
    assert.deepEqual(s.w.sync.calls, []);
  });
  await t.test("no consent", async () => {
    const s = conflicting();
    s.w.revokeConsent();
    await s.run();
    assert.deepEqual(s.w.sync.calls, []);
  });
  await t.test("consent withdrawn while the host merged", async () => {
    const s = conflicting();
    s.w.sync.onMerged = () => {
      s.w.revokeConsent();
    };
    await s.run();
    assert.equal(s.w.agents.calls.length, 0);
    assert.deepEqual(s.counted(), []);
  });
});

test("a permission without a numbered try starts nothing", async () => {
  const { w, run, counted } = conflicting();
  w.governor.next = { action: "continue" };
  await assert.rejects(run(), /numbered try/u);
  assert.equal(w.agents.calls.length, 0);
  assert.deepEqual(counted(), []);
});

test("an agent that fails is one notice, and not run again for the same two commits", async (t) => {
  const undecided = answer(() => ({
    ...{ resolved: false, summary: "both changed the limit" },
    ...{ reason: "UNTRUSTED-WORDS", files: [] },
  }));
  const garbage = () => ({ finalMessage: "I think it is fine now." });
  for (const [name, steps, reason] of [
    ["it cannot decide", [undecided], "undecided"],
    ["no usable result, twice", [garbage, garbage], "no-result"],
    ["the run failed", [fails("failed")], "no-result"],
  ] as const) {
    await t.test(name, async () => {
      const { w, run, reasons, counted, pushes } = conflicting();
      const from = w.head();
      w.governor.next = { action: "continue", conflictTry: TRY, repeated: [FILE] };
      w.agents.script(...steps);
      const outcome = await run();
      const [said = ""] = reasons(outcome);
      assert.match(said, new RegExp(`"${reason}"`, "u"));
      assert.match(said, /Conflicted before in this pull request/u);
      assert.doesNotMatch(said, /UNTRUSTED-WORDS/u);
      assert.match(said, /"endedStep":"run\.resolve-conflict"/u, "it holds nobody back in line");
      assert.deepEqual(counted(), ["started"]);
      assert.deepEqual(pushes(), []);
      assert.equal(w.sync.released, 1);

      // A duplicate says the same and runs nothing.
      assert.deepEqual(notices(await run()), notices(outcome));
      assert.equal(w.agents.calls.length, steps.length);

      // Cleared by a person's retry, and a new tip of the base is a new conflict.
      w.agents.script(settled);
      if (reason === "undecided") await w.effects.clearHead(THREAD, RESOLVE_ENDED_EFFECT, from);
      else w.sync.merged = { kind: "conflict", baseSha: "c".repeat(40) };
      assert.equal((await run()).reason, "branch-updated");
    });
  }
});

test("a result the host does not accept is not pushed", async (t) => {
  for (const reason of ["markers-left", "outside-conflict", "not-text", "lockfile"] as const) {
    await t.test(reason, async () => {
      const { w, ports, run, reasons, pushes } = conflicting();
      w.agents.script(settled);
      ports.concluded = { kind: "unresolved", reasons: [reason] };
      assert.match(reasons(await run()).join(), new RegExp(`"${reason}"`, "u"));
      assert.deepEqual(pushes(), []);
    });
  }
});

test("a file nobody touched counts only with the stated choice to keep it", async (t) => {
  for (const [name, choices, accepted] of [
    ["kept", [{ ...FILE, choice: "keep" }], true],
    ["not named", [], false],
    ["another one named", [{ path: "b.ts", choice: "keep" }], false],
    ["to be deleted, and still there", [{ ...FILE, choice: "delete" }], false],
  ] as const) {
    await t.test(name, async () => {
      const { w, ports, run, reasons, pushes } = conflicting();
      ports.concluded = { kind: "merged", head: RESOLVED, untouched: [FILE.path] };
      w.agents.script(answer(() => ({ resolved: true, summary: "s", files: [], choices })));
      const outcome = await run();
      assert.equal(pushes().length, accepted ? 1 : 0);
      if (!accepted) assert.match(reasons(outcome).join(), /"undecided"/u);
    });
  }
});

test("one repair turn is allowed for an answer that cannot be read", async () => {
  const { w, run, counted } = conflicting();
  w.agents.script(() => ({ finalMessage: "done" }), settled);
  assert.equal((await run()).reason, "branch-updated");
  assert.equal(w.agents.calls.length, 2);
  assert.deepEqual(counted(), ["started", "settled"]);
});

test("the repair turn cannot decide to keep a file nobody touched: it was not shown the conflict", async () => {
  const { w, ports, run, reasons, pushes } = conflicting();
  ports.concluded = { kind: "merged", head: RESOLVED, untouched: [FILE.path] };
  const choices = [{ ...FILE, choice: "keep" }];
  w.agents.script(
    () => ({ finalMessage: "done" }),
    answer(() => ({ resolved: true, summary: "s", files: [], choices })),
  );
  assert.match(reasons(await run()).join(), /"undecided"/u);
  assert.equal(pushes().length, 0);
});

test("only a model that certainly never started gives its try back", async () => {
  const refused: ScriptedStep = async (runner, request) => ({
    ...(await fails("capacity")(runner, request)),
    neverStarted: true,
  });
  for (const [step, expected] of [
    [refused, ["started", "returned"]],
    [fails("capacity"), ["started"]],
  ] as const) {
    const { w, run, counted } = conflicting();
    w.agents.script(step);
    await assert.rejects(run(), TransientError);
    assert.deepEqual(counted(), expected);
    assert.equal(w.sync.released, 1);
  }
});

test("a process that stayed in the checkout is reported when it is given back", async () => {
  const { w, ports, run } = conflicting();
  w.agents.script(async (runner, request) => ({
    ...(await settled(runner, request)),
    processLeft: true,
  }));
  await run();
  assert.deepEqual(ports.released, [{ processLeft: true }]);
});

test("a push of unknown outcome keeps the try open until the commit is seen", async () => {
  const { w, ports, run, counted } = conflicting();
  const from = w.head();
  w.agents.script(settled);
  ports.pushOutcome = { kind: "unknown" };
  await assert.rejects(run(), TransientError);
  assert.deepEqual(counted(), ["started"]);

  // It had arrived: the repeated job finishes it, and runs and pushes nothing.
  w.host.pushHead(w.pr, RESOLVED);
  const outcome = await run(from);
  assert.equal(outcome.reason, "branch-updated");
  assert.deepEqual(counted(), ["started", "settled"]);
  assert.deepEqual(await w.steps.byHead(THREAD, CLEAN_UPDATE_STEP), {});
  assert.equal(w.agents.calls.length, 1);
});

test("the resolver is an author beside the fixer, and unknown only while its push is", async (t) => {
  const cases: readonly (readonly [string, FixPushOutcome | null, string, string[]])[] = [
    ["arrived", null, "runners", ["beta", "alpha"]],
    ["unknown", { kind: "unknown" }, "unknown", ["beta", "alpha"]],
    ["refused", { kind: "head-moved", remoteHead: "d".repeat(40) }, "runners", ["beta"]],
  ];
  for (const [name, push, kind, runners] of cases) {
    await t.test(name, async () => {
      const { w, ports, run } = conflicting();
      await w.harness.threads.ensure(THREAD, w.pr.repo.slug, w.pr.number);
      const fixed = { runners: ["beta"], startHead: "c".repeat(40) };
      await w.effects.confirm(THREAD, FIX_AUTHOR_EFFECT, w.head(), fixed);
      w.agents.script(settled);
      ports.pushOutcome = push;
      await run().catch((error: unknown) => {
        assert.ok(error instanceof TransientError);
      });
      const scope = { host: w.host, repo: w.pr.repo };
      const wrote = await headAuthors(agentStepDeps(w.deps), scope, THREAD, w.pull());
      assert.equal(wrote.kind, kind);
      assert.deepEqual([...wrote.runners].sort(), [...runners].sort());
    });
  }
});

test("consent withdrawn during the inspection sends nothing, and the authors are not unknown", async () => {
  const { w, run, pushes } = conflicting();
  await w.harness.threads.ensure(THREAD, w.pr.repo.slug, w.pr.number);
  await w.effects.confirm(THREAD, FIX_AUTHOR_EFFECT, w.head(), {
    runners: ["beta"],
    startHead: "c".repeat(40),
  });
  w.agents.script(settled);
  w.sync.duringInspect = () => w.revokeConsent();
  const outcome = await run();
  assert.equal(outcome.reason, "no-consent");
  assert.deepEqual(pushes(), []);
  assert.equal(w.head(), w.pull().headSha);
  const wrote = await headAuthors(
    agentStepDeps(w.deps),
    { host: w.host, repo: w.pr.repo },
    THREAD,
    w.pull(),
  );
  assert.notEqual(wrote.kind, "unknown");
  const row = w.effects.all().find((one) => one.kind === "fix-push-outcome");
  assert.equal(row?.detail?.["outcome"], PUSH_NOT_SENT);
});

test("consent withdrawn while the agent ran stops the push", async () => {
  const { w, run, pushes } = conflicting();
  w.agents.script((runner, request) => {
    w.revokeConsent();
    return settled(runner, request);
  });
  await run();
  assert.deepEqual(pushes(), []);
});

test("shadow mode does all of it but the push, once", async () => {
  const { w, run, pushes, counted } = conflicting();
  const from = w.head();
  w.harness.mode = "shadow";
  w.agents.script(settled);
  const outcome = await run();
  assert.equal(outcome.reason, "update-shadowed");
  assert.equal(
    outcome.summary,
    "shadow mode: the update passed every check and nothing was pushed",
  );
  assert.equal(
    w.effects.all().find((row) => row.kind === "notice.terminal")?.detail?.["kept"],
    undefined,
  );
  assert.deepEqual(pushes(), ["push:dry-run"]);
  assert.equal(w.sync.calls.at(-1), "keepSettled");
  assert.equal(w.head(), from);
  assert.deepEqual(counted(), ["started", "settled"]);
  assert.equal((await run()).reason, "update-already-shadowed");
  assert.equal(w.agents.calls.length, 1);
});

test("shadow mode says when a settled conflict could not be kept", async () => {
  const words = {
    "too-large":
      "shadow mode: the update passed every check and nothing was pushed; what the agent made of the conflict could not be kept, because it is too large",
    failed:
      "shadow mode: the update passed every check and nothing was pushed; what the agent made of the conflict could not be kept, because it could not be stored",
  } as const;
  for (const why of ["too-large", "failed"] as const) {
    const { w, ports, run } = conflicting();
    w.harness.mode = "shadow";
    ports.kept = why;
    w.agents.script(settled);
    const outcome = await run();
    assert.equal(outcome.reason, "update-shadowed");
    assert.equal(outcome.summary, words[why]);
    assert.equal(
      w.effects.all().find((row) => row.kind === "notice.terminal")?.detail?.["kept"],
      why,
    );
  }
});

test("a merge whose checks give no pass is one notice, counted, and not pushed", async (t) => {
  const old = [{ command: "unit-tests", names: ["adds"], count: 1 }];
  const obstacle = { name: "install", why: "setup-failed" } as const;
  const cases: readonly (readonly [string, CheckRun])[] = [
    ["check-failed", { kind: "failed", name: "unit-tests", output: "PRINTED-TEXT" }],
    ["check-fails-on-base", { kind: "not-the-fix", name: "unit-tests" }],
    ["check-fails-on-base", { kind: "held", why: "unproven", old }],
    ["check-fails-on-base", { kind: "passed", old }],
    ["check-failed", { kind: "undecided", name: "unit-tests", obstacle }],
    ["checks-not-run", { kind: "unknown", name: "install", why: "not-started" }],
  ];
  for (const [reason, checks] of cases) {
    for (const mode of ["live", "shadow"] as const) {
      await t.test(`${checks.kind}, ${mode}`, async () => {
        const { w, ports, run, reasons, pushes, counted } = conflicting();
        w.harness.mode = mode;
        ports.checks = checks;
        w.agents.script(settled);
        const outcome = await run();
        const said = reasons(outcome).join();
        assert.match(said, new RegExp(`"${reason}"`, "u"));
        assert.doesNotMatch(said, /PRINTED-TEXT/u);
        // A person repairs another branch when the base fails by itself.
        const onBase = reason === "check-fails-on-base";
        assert.equal(/repair the base branch first/u.test(said), onBase);
        assert.match(said, /bot:retry/u, "the word for another try is there");
        // It may have failed before the merge, so the merge alone is never blamed.
        const either =
          /passes on the base branch\. The cause is the merge or this pull request's own/u;
        assert.equal(either.test(said), checks.kind === "failed");
        assert.deepEqual(pushes(), []);
        assert.deepEqual(counted(), ["started"]);
        // A duplicate says the same and runs neither a model nor a check.
        const calls = w.sync.calls.filter((call) => call.startsWith("runChecks")).length;
        assert.deepEqual(notices(await run()), notices(outcome));
        assert.equal(w.agents.calls.length, 1);
        assert.equal(calls, 1);
        assert.equal(w.sync.calls.filter((call) => call.startsWith("runChecks")).length, 1);
      });
    }
  }
});

test("consent, the head and holds are read before the checks and after them", async (t) => {
  const changes: Readonly<Record<string, (w: World) => void>> = {
    "consent withdrawn": (w) => {
      w.revokeConsent();
    },
    "somebody pushed": (w) => {
      w.host.pushHead(w.pr, "9".repeat(40));
    },
    "a hold in the description": (w) => {
      w.host.editPr(w.pr, { body: '<!-- bot:hold-merge reason="later" -->' });
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    await t.test(`${name} while they ran`, async () => {
      const { w, ports, run } = conflicting();
      w.agents.script(settled);
      ports.checks = () => {
        change(w);
        return { kind: "passed" };
      };
      await run();
      assert.equal(w.sync.calls.at(-1), `runChecks:${RESOLVED}`);
    });
    await t.test(`${name} before: they do not run`, async () => {
      const { w, ports, run } = conflicting();
      w.agents.script(settled);
      const concluded = ports.concluded;
      Object.defineProperty(ports, "concluded", {
        get: () => {
          change(w);
          return concluded;
        },
      });
      await run();
      assert.equal(w.sync.calls.at(-1), "conclude");
    });
  }
});

test("the pull request on the other side is counted with the file and named by its number", async () => {
  const s = conflicting();
  const { w } = s;
  const other = w.host.addPr({ state: "merged", title: "TITLE-MARK" });
  const merge = other.mergeCommit ?? "";
  const text = "ours or theirs\n";
  s.ports.conflict = {
    ...s.ports.conflict,
    files: [
      { path: "src/new.ts", text, renamedFrom: "src/old.ts", broughtBy: merge },
      { path: "src/b.ts", text, broughtBy: merge },
      { path: "src/c.ts", text, broughtBy: "8".repeat(40) },
      { path: "src/d.ts", text },
    ],
  };
  w.agents.script(answer(() => ({ resolved: false, summary: "no", reason: "unclear", files: [] })));
  const outcome = await s.run();
  const otherPr = other.ref.number;
  assert.deepEqual(w.governor.questions[0]?.conflictFiles, [
    { path: "src/new.ts", renamedFrom: "src/old.ts", otherPr },
    { path: "src/b.ts", otherPr },
    { path: "src/c.ts" },
    { path: "src/d.ts" },
  ]);
  // One read for each commit, not for each file.
  assert.equal(w.host.callsTo("prs.mergedWith").length, 2);
  const said = new RegExp(`came in with pull request ${String(otherPr)}\\.`, "u");
  assert.match(s.reasons(outcome).join(), said);
  assert.ok(!s.reasons(outcome).join().includes("TITLE-MARK"), "a title is somebody's text");
  // The same notice again names it too.
  assert.match(s.reasons(await s.run()).join(), said);
});

test("a code host that cannot name the pull request holds nothing up", async (t) => {
  const scene = (): Scene => {
    const s = conflicting();
    const file = { ...FILE, text: "x\n", broughtBy: "7".repeat(40) };
    s.ports.conflict = { ...s.ports.conflict, files: [file] };
    s.w.agents.script(settled);
    return s;
  };
  await t.test("the read fails", async () => {
    const s = scene();
    s.w.host.fail("prs.mergedWith", "transient");
    assert.equal((await s.run()).reason, "branch-updated");
    assert.deepEqual(s.w.governor.questions[0]?.conflictFiles, [FILE]);
    assert.ok(s.w.log.events.some(({ name }) => name === "resolve.other-pull-unknown"));
  });
  await t.test("it has no such read", async () => {
    const s = scene();
    Object.assign(s.w.host.prs, { mergedWith: undefined });
    assert.equal((await s.run()).reason, "branch-updated");
    assert.deepEqual(s.w.governor.questions[0]?.conflictFiles, [FILE]);
  });
  await t.test("it does not answer", async () => {
    const s = scene();
    Object.assign(s.w.host.prs, {
      mergedWith: () => {
        // Everything that waits for the answer is set up by the next turn.
        setImmediate(() => {
          s.w.clock.advance(NAMING_MS);
        });
        return new Promise<never>(() => undefined);
      },
    });
    assert.equal((await s.run()).reason, "branch-updated");
    assert.deepEqual(s.w.governor.questions[0]?.conflictFiles, [FILE]);
  });
});
