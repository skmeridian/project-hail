import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildItemInsert } from "../../../src/core/buildItems.js";
import type { JsonValue, NewJob } from "../../../src/core/types.js";
import type {
  BuildCheckout,
  BuildCheckoutRequest,
  BuildPushOutcome,
} from "../../../src/pipeline/handlers/buildPorts.js";
import { createConsentReader, ownBuildOf } from "../../../src/pipeline/consent/index.js";
import type { BranchChange } from "../../../src/forge/types.js";
import type { BuildingPorts, BuildSettings } from "../../../src/pipeline/handlers/ports.js";
import type { FakeCodeHostOptions } from "../../fakes/fakeCodeHost.js";
import { BASE, MINUTE, PLAN, setup } from "./buildLookFixture.js";
import { BOT, BOT_ID, MONA } from "./harness.js";

const DIGEST = "d".repeat(64);
const COMMIT = "c".repeat(40);
const TIP = "a".repeat(40);
const OTHER = "e".repeat(40);
const BRANCH = "hail/issue-12";
const MARKER = "<!-- hail-build:12 -->";
const FACTS = {
  ...{ summary: "Made the change.", leftOut: [], rules: [], tests: [], proof: null },
  builders: ["agent-a"],
  holds: [{ kind: "concern" as const, text: "It changes a price." }],
};

class Died extends Error {}

/** An issue whose build is saved. `dieAt` ends the worker at one of its writes. */
async function saved(
  over: Partial<BuildItemInsert> = {},
  build: Partial<BuildSettings> = {},
  options: FakeCodeHostOptions = {},
) {
  const s = await setup(build, {}, options);
  const { host, deps, clock } = s.w;
  const world = {
    published: [] as { readonly branch: string; readonly commit: string }[],
    restored: [] as BuildCheckoutRequest[],
    released: 0,
    lost: false,
    merge: "clean" as "clean" | "conflict" | "unread",
    push: null as BuildPushOutcome | null,
    onPush: (): unknown => undefined,
  };
  const life = { writes: 0, dieAt: 0, after: true, dead: false, inside: false };
  /** One write of the worker. When it dies, nothing it does afterwards has an effect. */
  const write = async <T>(make: () => Promise<T>): Promise<T> => {
    if (life.dead) throw new Died("dead");
    // Both or neither: what one transaction writes is one write.
    if (life.inside) return make();
    life.writes += 1;
    const last = life.writes === life.dieAt;
    if (last && !life.after) {
      life.dead = true;
      throw new Died("before the write");
    }
    life.inside = true;
    const value = await make().finally(() => {
      life.inside = false;
    });
    if (last) {
      life.dead = true;
      throw new Died("after the write");
    }
    return value;
  };
  const mortal = <T extends object>(target: T, name: keyof T & string): void => {
    const old = (target[name] as (...args: unknown[]) => Promise<unknown>).bind(target);
    Object.defineProperty(target, name, {
      configurable: true,
      value: (...args: unknown[]) => write(() => old(...args)),
    });
  };
  const checkout = (): BuildCheckout =>
    ({
      ...{ cwd: "/work/build", scratchDir: "/work/scratch", workspaceId: "ws-build" },
      changed: () => Promise.resolve({ paths: ["src/example.ts"], added: [], shortened: [] }),
      mergesCleanly: () => Promise.resolve(world.merge),
      publish: (branch: string, commit: string) =>
        write(async () => {
          await world.onPush();
          world.published.push({ branch, commit });
          if (world.push !== null) return world.push;
          const there = await host.repo.branchHead(s.repo, branch);
          if (there !== null && there !== commit)
            return { kind: "branch-taken" as const, head: there };
          if (there === commit) return { kind: "already" as const, head: commit };
          host.setBranch(s.repo, branch, commit);
          return { kind: "pushed" as const, head: commit, files: 1 };
        }),
      release: () => {
        world.released += 1;
        return Promise.resolve();
      },
    }) as unknown as BuildCheckout;
  const role = s.w.agent.settings?.review;
  assert.ok(role);
  const building: BuildingPorts = {
    settingsFor: () => ({ ...role, assignment: { ...role.assignment, role: "build" } }),
    checkouts: {
      acquire: () => Promise.reject(new Error("nothing is built here")),
      restore: (request) => {
        world.restored.push(request);
        return Promise.resolve(world.lost ? null : checkout());
      },
    },
    answers: () => ({
      stored: () => Promise.resolve(null),
      storeAnswer: () => Promise.resolve(),
    }),
    ...{ corrections: () => 1, maxChangedLines: () => 600, maxReplans: () => 2 },
    titleTemplate: () => "{title} (#{issue})",
    ...{ isTestFile: () => true, scanPush: () => ({ push: true }) },
  };
  Object.assign(deps.agentStep, { building });
  s.issue(12);
  await s.stands(12, {
    ...{ state: "ready", reason: "build-saved", planNumber: 1, planBase: BASE },
    ...{ plan: { ...PLAN, parts: [], evidence: [], concerns: [] } as unknown as JsonValue },
    planDigest: DIGEST,
    ...over,
  });
  const row0 = await s.row(12);
  await s.items.compareAndSet(s.key(12), "ready", row0.revision, "ready", {
    result: { saved: { commit: COMMIT, base: BASE, planDigest: DIGEST }, at: clock.now() },
    resultFacts: FACTS,
  });
  const { planning } = deps.agentStep;
  assert.ok(planning);
  mortal(s.items, "compareAndSet");
  mortal(planning, "leaveSlot");
  mortal(deps.holds, "place");
  mortal(deps.effects, "reserve");
  mortal(deps.effects, "confirm");
  host.around = write;
  const pulls = () => host.prs.list(s.repo, { state: "all" });
  return {
    ...{ s, host, world, life, pulls },
    holds: () => deps.holds.history("octo-org/widgets#13"),
    /** Every first job of a pull request that was queued with a row. */
    firsts: (): NewJob[] => s.next.filter(({ kind }) => kind.startsWith("pr.")),
    /** The regular look, again and again, with time between. */
    goesOn: async (looks = 12): Promise<string | undefined> => {
      life.dead = false;
      life.dieAt = 0;
      let reason: string | undefined;
      for (let count = 0; count < looks; count += 1) {
        clock.advance(11 * MINUTE);
        ({ reason } = await s.look());
        if (["open", "stopped", "done"].includes((await s.row(12)).state)) break;
      }
      return reason;
    },
  };
}
type Saved = Awaited<ReturnType<typeof saved>>;

/** Hail may work on it by the word of the person who labelled the issue, and knows who wrote it. */
async function assertMayGoOn(t: Saved, name: string): Promise<void> {
  const [pull] = await t.pulls();
  assert.ok(pull);
  const { deps, host } = t.s.w;
  const threadKey = `octo-org/widgets#${String(pull.ref.number)}`;
  const recorded = await deps.effects.list("fix-author", { threadKey });
  assert.deepEqual(
    recorded.map(({ key, state, detail }) => [key, state, detail]),
    [
      [
        COMMIT,
        "confirmed",
        { runners: ["agent-a"], startHead: BASE, commits: [COMMIT], build: true },
      ],
    ],
    name,
  );
  const at = "2026-01-02T09:00:00Z";
  const created = { kind: "created", actorId: BOT_ID, before: "0".repeat(40), after: COMMIT, at };
  const decide = createConsentReader({
    ...{ isTrustedAuthor: ({ id }) => id === "u-mona", selfAccountIds: [BOT_ID] },
    policy: { mode: "label", label: "bot" },
    getPr: (ref) => host.prs.get(ref),
    threadKeyOf: () => threadKey,
    stopsOf: () => Promise.resolve([]),
    labelAppliedBy: () => Promise.resolve({ actor: { ...BOT, id: BOT_ID }, at }),
    branchChanges: () =>
      Promise.resolve({ cutOff: false, changes: [created as unknown as BranchChange] }),
    ownPushes: (key) => deps.effects.list("fix-author", { threadKey: key }),
    ownBuildOf: (of) =>
      ownBuildOf(
        {
          ...{ items: t.s.items, toldOf: () => Promise.resolve([]) },
          stableId: () => Promise.resolve(t.s.key(12).repoId),
        },
        of,
      ),
  });
  assert.equal((await decide(pull.ref)).reason, "granted", name);
}

/** Exactly one of everything, and in the right state. */
async function assertOpened(t: Saved, name: string): Promise<void> {
  const row = await t.s.row(12);
  assert.deepEqual([row.state, row.reason], ["open", "build-open"], name);
  assert.ok(row.nextTryAt !== null && row.nextTryAt > t.s.w.clock.now(), name);
  assert.ok(row.nextTryAt.getTime() <= t.s.w.clock.now().getTime() + 30 * MINUTE, name);
  const pulls = await t.pulls();
  assert.equal(pulls.length, 1, `${name}: one pull request`);
  assert.equal(pulls[0]?.ref.number, row.pullNumber, name);
  assert.deepEqual(pulls[0]?.labels, ["bot"], name);
  assert.deepEqual([pulls[0]?.headBranch, pulls[0]?.headSha], [BRANCH, COMMIT], name);
  assert.ok(pulls[0]?.body.includes(MARKER), name);
  const holds = await t.s.w.deps.holds.history(`octo-org/widgets#${String(row.pullNumber)}`);
  assert.deepEqual(
    holds.map(({ id, reason, liftedAt }) => [id, reason, liftedAt]),
    [["build:1", "It changes a price.", null]],
    name,
  );
  assert.equal(t.firsts().length, 1, `${name}: one first job`);
  await assertMayGoOn(t, name);
  assert.equal(t.s.said.filter(({ reason }) => reason === "build-open").length, 1, name);
  assert.ok(t.world.published.every(({ commit }) => commit === COMMIT));
  assert.equal(t.world.restored.length, t.world.released, `${name}: every checkout is given back`);
}

describe("opening the pull request of a saved build", () => {
  it("opens one with its hold, its label, a word on the issue and its first job", async () => {
    const t = await saved();
    await t.goesOn();
    await assertOpened(t, "without a crash");
    const [pull] = await t.pulls();
    assert.match(pull?.title ?? "", /^Widget 12 \(#12\)$/u);
    assert.match(pull?.body ?? "", /^Closes #12\./u);
    assert.match(t.s.written().at(-1)?.body ?? "", /Hail opened #\d+\./u);
  });

  it("is finished by the next worker, whichever write was the last of the first one", async () => {
    const whole = await saved();
    await whole.goesOn();
    const { writes } = whole.life;
    assert.ok(writes > 12);
    for (let dieAt = 1; dieAt <= writes; dieAt += 1) {
      for (const after of [true, false]) {
        const t = await saved();
        Object.assign(t.life, { dieAt, after });
        t.s.w.clock.advance(11 * MINUTE);
        await t.s.look();
        // The later looks of the first run belong to the same count.
        for (let more = 0; more < 12 && !t.life.dead; more += 1) {
          t.s.w.clock.advance(11 * MINUTE);
          await t.s.look();
        }
        const name = `dies ${after ? "after" : "before"} write ${String(dieAt)}`;
        assert.ok(t.life.dead, name);
        await t.goesOn();
        await assertOpened(t, name);
      }
    }
  });

  it("stops with one word when the issue is withdrawn before the label is set", async () => {
    const cases = [
      { name: "before the push", at: (t: Saved, act: () => void) => (t.world.onPush = act) },
      {
        name: "before the pull request",
        at: (t: Saved, act: () => void) => t.host.whileWaiting("prs.create", act),
      },
      {
        name: "before the label",
        at: (t: Saved, act: () => void) => t.host.whileWaiting("labels.add", act),
      },
    ];
    for (const { name, at } of cases) {
      const t = await saved();
      at(t, () => {
        t.s.issue(12, { state: "closed" });
      });
      await t.goesOn();
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.reason], ["stopped", "issue-closed"], name);
      const pulls = await t.pulls();
      assert.equal(pulls.length, name === "before the label" ? 1 : 0, name);
      assert.deepEqual(
        pulls.flatMap(({ labels }) => labels),
        [],
        name,
      );
      assert.deepEqual([t.firsts().length, t.s.said.length], [0, 1], name);
      const said = t.s.written().at(-1)?.body ?? "";
      assert.match(said, pulls.length === 1 ? /Its pull request is #\d+/u : /`hail\/issue-12`/u);
    }
  });

  it("takes what a person did between two writes for their word", async () => {
    // Off after it was set: a no.
    const label = await saved();
    label.host.whenSent("comments.post", async () => {
      const [pull] = await label.pulls();
      assert.ok(pull);
      label.host.editPr(pull.ref, { labels: [] });
      label.life.dead = true;
    });
    await label.goesOn(1);
    await label.goesOn();
    const row = await label.s.row(12);
    assert.deepEqual([row.state, row.reason], ["stopped", "build-pull-declined"]);
    assert.deepEqual((await label.pulls())[0]?.labels, []);
    assert.equal(label.firsts().length, 0);

    // A hold that was lifted is not placed again.
    const hold = await saved();
    hold.host.whileWaiting("labels.add", async () => {
      const [pull] = await hold.pulls();
      const key = `octo-org/widgets#${String(pull?.ref.number)}`;
      await hold.s.w.deps.holds.lift(key, "build:1", { id: "u-mona", login: "mona" });
      hold.life.dead = true;
    });
    await hold.goesOn(1);
    await hold.goesOn();
    const number = String((await hold.s.row(12)).pullNumber);
    assert.equal((await hold.s.row(12)).state, "open");
    assert.deepEqual(await hold.s.w.deps.holds.active(`octo-org/widgets#${number}`), []);

    // Closed right after it was opened: not opened again.
    const closed = await saved();
    closed.host.whileWaiting("labels.add", async () => {
      const [pull] = await closed.pulls();
      assert.ok(pull);
      closed.host.editPr(pull.ref, { state: "closed" });
      closed.life.dead = true;
    });
    await closed.goesOn(1);
    await closed.goesOn();
    const end = await closed.s.row(12);
    assert.deepEqual([end.state, end.reason], ["stopped", "build-pull-closed"]);
    assert.equal((await closed.pulls()).length, 1);
  });

  it("counts a merge into another branch as no end of the work", async () => {
    for (const baseBranch of ["main", "release"]) {
      const t = await saved();
      t.host.whileWaiting("labels.add", async () => {
        const [pull] = await t.pulls();
        assert.ok(pull);
        t.host.editPr(pull.ref, { state: "merged", baseBranch });
        t.life.dead = true;
      });
      await t.goesOn(1);
      await t.goesOn();
      const row = await t.s.row(12);
      const elsewhere = ["stopped", "build-merged-elsewhere", "merged", null];
      assert.deepEqual(
        [row.state, row.reason, row.pullState, row.completion],
        baseBranch === "main" ? ["done", "build-merged", "merged", "full"] : elsewhere,
      );
    }
  });

  it("sets no label when somebody says off on the pull request", async () => {
    const t = await saved();
    t.host.whileWaiting("labels.add", async () => {
      const [pull] = await t.pulls();
      assert.ok(pull);
      t.host.addComment({ kind: "pr", ...pull.ref }, MONA, "bot:off");
    });
    await t.goesOn();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.reason], ["stopped", "build-pull-declined"]);
    assert.deepEqual((await t.pulls())[0]?.labels, []);
  });

  it("never takes over a pull request that is not its own, and uses no name twice", async () => {
    for (const [name, seed] of [
      ["somebody else's", { author: { login: "bob", id: "u-bob" } }],
      ["from a fork", { author: BOT, headIsFork: true }],
      ["closed before", { author: BOT, state: "closed" as const }],
    ] as const) {
      const t = await saved();
      const old = t.host.addPr({
        ...{ slug: "octo-org/widgets", number: 40, headBranch: BRANCH, body: MARKER, ...seed },
      });
      await t.goesOn();
      const row = await t.s.row(12);
      assert.equal(row.state, "open", `${name}: ${String(row.reason)}`);
      assert.notEqual(row.pullNumber, old.ref.number, name);
      assert.equal(row.branch, name === "from a fork" ? BRANCH : `${BRANCH}-round-2`, name);
    }
  });

  it("takes the next name when somebody took the branch before the push", async () => {
    const t = await saved();
    t.world.onPush = () => {
      t.world.onPush = () => undefined;
      t.host.setBranch(t.s.repo, BRANCH, OTHER);
    };
    await t.goesOn();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.branch], ["open", `${BRANCH}-round-2`]);
    assert.equal(await t.host.repo.branchHead(t.s.repo, BRANCH), OTHER);
  });

  it("puts the build on a base that moved only when the two fit", async () => {
    const moves = (t: Saved, same: boolean): void => {
      t.host.setBranch(t.s.repo, "main", TIP);
      const text = `export const a = ${same ? "1" : "2"};\n`;
      t.host.setFile(t.s.repo, TIP, "src/example.ts", text);
    };
    const same = await saved();
    moves(same, true);
    same.world.merge = "conflict";
    await same.goesOn();
    assert.equal((await same.s.row(12)).state, "open", "nothing that it touches moved");

    const clean = await saved();
    moves(clean, false);
    await clean.goesOn();
    const { resultFacts } = await clean.s.row(12);
    assert.equal(resultFacts?.holds.length, 2, "no required check tests the merge");
    assert.match((await clean.pulls())[0]?.body ?? "", /no required check tests the merge/u);

    const clash = await saved({ planNumber: 1 });
    moves(clash, false);
    clash.world.merge = "conflict";
    // Only this look: afterwards the planner would be asked, who has no answer here.
    await clash.goesOn(1);
    const row = await clash.s.row(12);
    assert.deepEqual([row.replans, row.branch, row.result], [1, null, null]);
    assert.deepEqual(await clash.pulls(), []);
    assert.deepEqual(clash.world.published, []);

    const often = await saved();
    const before = await often.s.row(12);
    await often.s.items.compareAndSet(often.s.key(12), "ready", before.revision, "ready", {
      replans: 2,
    });
    moves(often, false);
    often.world.merge = "conflict";
    await often.goesOn();
    const last = await often.s.row(12);
    assert.deepEqual([last.state, last.reason], ["stopped", "build-base-conflict"]);
  });

  it("stops at an answer that no repetition changes, and names it once", async () => {
    for (const [reason, change] of [
      ["build-result-lost", (t: Saved) => (t.world.lost = true)],
      [
        "build-push-denied",
        (t: Saved) => (t.world.push = { kind: "remote-refused", because: "branch-rules" }),
      ],
      ["build-pull-refused", (t: Saved) => t.host.fail("prs.create", "forbidden")],
    ] as const) {
      const t = await saved();
      change(t);
      await t.goesOn();
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.reason], ["stopped", reason]);
      assert.deepEqual(
        t.s.said.map((said) => said.reason),
        [reason],
      );
    }
  });

  it("asks a person when it takes too long", async () => {
    const t = await saved();
    t.world.push = { kind: "unknown" };
    await t.goesOn(40);
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.reason], ["stopped", "build-opening-stuck"]);
    assert.ok(t.world.published.length <= 20);
  });

  it("waits for a place, and says so once after a while", async () => {
    const t = await saved({}, { maxOpenPrs: 1 });
    const other = t.host.addPr({ slug: "octo-org/widgets", number: 40, author: BOT });
    await t.goesOn(9);
    assert.deepEqual(t.s.said, []);
    await t.goesOn(9);
    assert.deepEqual(
      t.s.said.map(({ reason }) => reason),
      ["build-no-place"],
    );
    assert.equal((await t.pulls()).length, 1);
    t.host.editPr(other.ref, { state: "closed" });
    await t.goesOn();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.placeWaitAt], ["open", null]);
  });

  it("places a hold when the code host would close another issue", async () => {
    const t = await saved();
    // A list that is not complete may hold any issue.
    t.host.fail("prs.closes", "truncated");
    await t.goesOn();
    const { pullNumber } = await t.s.row(12);
    const holds = await t.s.w.deps.holds.active(`octo-org/widgets#${String(pullNumber)}`);
    assert.deepEqual(holds.map(({ id }) => id).sort(), ["build:1", "build:closes"]);
  });

  it("leaves no pull request without its holds, whatever ends it", async () => {
    const byHand = async (t: Saved): Promise<string[]> => {
      const [pull] = await t.pulls();
      assert.ok(pull);
      assert.equal((await t.s.row(12)).pullNumber, pull.ref.number);
      t.host.editPr(pull.ref, { labels: ["bot"], state: "open" });
      const key = `octo-org/widgets#${String(pull.ref.number)}`;
      return (await t.s.w.deps.holds.active(key)).map(({ id }) => id).sort();
    };
    /** Runs `act` when the pull request exists and nothing was done to it yet. */
    const early = (t: Saved, act: (t: Saved) => unknown) => {
      const { holds } = t.s.w.deps;
      const place = holds.place.bind(holds);
      let first = true;
      Object.defineProperty(holds, "place", {
        value: async (...args: Parameters<typeof place>) => {
          if (first) await act(t);
          first = false;
          return place(...args);
        },
      });
    };
    const first = async (t: Saved) => {
      const [pull] = await t.pulls();
      assert.ok(pull);
      return pull.ref;
    };
    const cases: readonly [string, string, (t: Saved) => void][] = [
      [
        "withdrawn",
        "issue-closed",
        (t) => {
          early(t, () => t.s.issue(12, { state: "closed" }));
        },
      ],
      [
        "off",
        "build-pull-declined",
        (t) => {
          early(t, async () =>
            t.host.addComment({ kind: "pr", ...(await first(t)) }, MONA, "bot:off"),
          );
        },
      ],
      [
        "closed",
        "build-pull-closed",
        (t) => {
          early(t, async () => t.host.editPr(await first(t), { state: "closed" }));
        },
      ],
      [
        "never labelled",
        "build-opening-stuck",
        (t) => {
          t.host.fail("labels.add", "transient", { times: 1000 });
        },
      ],
    ];
    for (const [name, reason, act] of cases) {
      const t = await saved();
      // What it closes is never known in time.
      t.host.fail("prs.closes", "truncated", { times: 1000 });
      act(t);
      await t.goesOn(80);
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.reason], ["stopped", reason], name);
      assert.deepEqual(await byHand(t), ["build:1", "build:closes"], name);
    }
  });

  it("ends what it began when building is switched off meanwhile", async () => {
    // The worker is gone at that moment, and the next one reads the new settings.
    for (const pullIsThere of [false, true]) {
      const t = await saved();
      const { planning } = t.s.w.deps.agentStep;
      assert.ok(planning);
      const buildFor = planning.buildFor.bind(planning);
      let jobReason: string | undefined;
      const place = t.s.w.deps.holds.place.bind(t.s.w.deps.holds);
      const switchOff = async () => {
        t.life.dead = true;
        Object.assign(planning, {
          buildFor: (repo: typeof t.s.repo) => {
            const build = buildFor(repo);
            return build === null ? null : { ...build, enabled: false };
          },
        });
        const [pull] = await t.pulls();
        if (pull === undefined) return;
        const { job } = await t.s.w.run({
          ...{ kind: "pr.labeled", threadKey: `octo-org/widgets#${String(pull.ref.number)}` },
          ...{ dedupeKey: "by-hand", payload: { action: "labeled", label: "bot" } },
        });
        jobReason = job.outcome?.reason;
      };
      if (pullIsThere)
        Object.defineProperty(t.s.w.deps.holds, "place", {
          value: async (...args: Parameters<typeof place>) => {
            if (jobReason === undefined) await switchOff();
            return place(...args);
          },
        });
      else t.world.onPush = switchOff;
      await t.goesOn(1);
      await t.goesOn();
      const row = await t.s.row(12);
      const name = pullIsThere ? "with a pull request" : "before it";
      assert.deepEqual([row.state, row.reason], ["stopped", "build-disabled"], name);
      const pulls = await t.pulls();
      assert.deepEqual(
        pulls.map(({ labels }) => labels),
        pullIsThere ? [[]] : [],
      );
      assert.equal(jobReason, pullIsThere ? "build-opening" : undefined);
      // A row that has ended is left alone.
      assert.equal((await t.s.look()).reason, "build-disabled");
    }
  });

  it("sends nothing for a row that another worker has moved on", async () => {
    const t = await saved();
    const { planning } = t.s.w.deps.agentStep;
    assert.ok(planning);
    const { building } = t.s.w.deps.agentStep;
    assert.ok(building);
    const restore = building.checkouts.restore.bind(building.checkouts);
    let slept = false;
    Object.assign(building.checkouts, {
      restore: async (...args: Parameters<typeof restore>) => {
        const checkout = await restore(...args);
        if (!slept) {
          slept = true;
          const row = await t.s.row(12);
          const branch = `${BRANCH}-round-2`;
          await t.s.items.compareAndSet(t.s.key(12), "opening", row.revision, "opening", {
            ...{ branch, marker: "<!-- hail-build:12:2 -->" },
          });
        }
        return checkout;
      },
    });
    await t.goesOn();
    assert.ok(t.world.published.every(({ branch }) => branch === `${BRANCH}-round-2`));
  });

  it("leaves the pull request alone while it is being opened", async () => {
    const t = await saved();
    let reason: string | undefined;
    t.host.whileWaiting("labels.add", async () => {
      const [pull] = await t.pulls();
      assert.ok(pull);
      const { result, job } = await t.s.w.run({
        ...{ kind: "pr.labeled", threadKey: `octo-org/widgets#${String(pull.ref.number)}` },
        ...{ dedupeKey: "by-hand", payload: { action: "labeled", label: "bot" } },
      });
      assert.equal(typeof result, "string");
      reason = job.outcome?.reason;
    });
    await t.goesOn();
    assert.equal(reason, "build-opening");
    assert.equal((await t.s.row(12)).state, "open");
  });
});
