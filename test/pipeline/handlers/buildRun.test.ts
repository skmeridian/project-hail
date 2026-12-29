import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { beginLine, endLine } from "../../../src/pipeline/protocol/extract.js";
import type { BuildCheckResult } from "../../../src/pipeline/handlers/buildCheck.js";
import { runBuild } from "../../../src/pipeline/handlers/buildRun.js";
import type { BuildRunPorts, StoredBuildAnswer } from "../../../src/pipeline/handlers/buildRun.js";
import { PlanStoppedError } from "../../../src/pipeline/handlers/planRun.js";
import type { PlanStop, PlanTurn } from "../../../src/pipeline/handlers/planRun.js";

const PLAN_TEST = { file: "test/widget.test.ts", name: "turns the widget" };
const HOLD = { kind: "concern", text: "touches money" } as const;
const proof = { outcome: "proven", reason: "It failed before." } as const;
const GOOD: BuildCheckResult = { kind: "good", proof, holds: [HOLD] };
const AGAIN: BuildCheckResult = { kind: "again", code: "build-checks-failed", tell: "1 failed" };
const text = (nonce: string, outcome = "built", summary = "Done."): PlanTurn => {
  const partial = outcome === "blocked" || outcome === "too-large";
  const result = {
    ...{ outcome, summary, tests: [], completion: partial ? "partial" : "full" },
    leftOut: partial ? ["the rest"] : [],
  };
  return {
    kind: "answer",
    text: `${beginLine(nonce)}\n${JSON.stringify(result)}\n${endLine(nonce)}`,
  };
};

/** What outlives a worker: the stored answer, the kept patches and the saved commits. */
class World {
  answer: StoredBuildAnswer | null = null;
  readonly kept = new Map<string, string>();
  readonly saved = new Set<string>();
  /** First turns that began. */
  began = 0;
  /** The files that agents made; each turn makes new ones. */
  turns = 0;
}
interface Script {
  readonly turns?: readonly (PlanTurn | PlanStop | "no-files")[];
  readonly checks?: readonly BuildCheckResult[];
  readonly stops?: readonly (PlanStop | null)[];
  readonly secrets?: "none" | "found" | "incomplete";
  readonly keepTooLarge?: boolean;
  readonly saveTooLarge?: boolean;
  /** No agent is free: the turn ends before it begins. */
  readonly paused?: boolean;
  /** The provider refuses before a model starts: the turn was counted and is taken back. */
  readonly overloaded?: boolean;
  /** Called before and after every port, to let a worker die there. */
  readonly at?: (point: string) => void;
}

function worker(world: World, script: Script = {}, nonce = "build_nonce_0001") {
  const calls: string[] = [];
  const checked: string[] = [];
  let tree: string | null = null;
  const [turns, checks, stops] = [script.turns ?? [], script.checks ?? [], script.stops ?? []];
  let [asks, looks, stopLooks] = [0, 0, 0];
  const port =
    <A extends unknown[], T>(name: string, act: (...args: A) => T) =>
    (...args: A): Promise<T> => {
      try {
        calls.push(name);
        script.at?.(`before ${name}`);
        const value = act(...args);
        script.at?.(`after ${name}`);
        return Promise.resolve(value);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error("odd"));
      }
    };
  const agent = port("ask", () => {
    if (script.paused === true) throw new Error("every agent is paused");
    const turn = turns[asks++] ?? text(nonce);
    if (turn !== "no-files") tree = `files-${String(++world.turns)}`;
    if (turn === "no-files") return text(nonce);
    if (typeof turn === "string") throw new PlanStoppedError(turn);
    return turn;
  });
  const ports: BuildRunPorts = {
    stored: port("stored", () => world.answer),
    storeAnswer: port("storeAnswer", (answer: StoredBuildAnswer) => {
      world.answer = answer;
    }),
    began: port("began", () => {
      world.began += 1;
    }),
    notBegun: port("notBegun", () => {
      world.began -= 1;
    }),
    resume: port("resume", (work: string) => {
      tree = world.kept.get(work) ?? null;
      return tree !== null;
    }),
    ask: async (_question, count) => {
      script.at?.("before spend");
      if (script.paused !== true) await count.begin();
      if (script.overloaded === true) {
        await count.undo();
        return { kind: "failed", reason: "agent-unavailable", transient: true };
      }
      return agent();
    },
    commit: port("commit", () => tree),
    secrets: port("secrets", () => script.secrets ?? "none"),
    keep: port("keep", () => {
      if (script.keepTooLarge === true) return { kind: "too-large" } as const;
      const work = `work-${String(world.kept.size + 1)}`;
      world.kept.set(work, tree ?? "");
      return { kind: "kept", work } as const;
    }),
    check: port("check", (commit: string, tests: readonly { readonly file: string }[]) => {
      assert.deepEqual(tests, [PLAN_TEST], "the plan's test, as the builder named none");
      checked.push(commit);
      return checks[looks++] ?? GOOD;
    }),
    checkStop: port("checkStop", () => stops[stopLooks++] ?? null),
    save: port("save", (commit: string) => {
      if (script.saveTooLarge === true) return { kind: "too-large" } as const;
      world.saved.add(commit);
      return { kind: "kept", commit } as const;
    }),
    close: () => {
      calls.push("close");
      return Promise.resolve();
    },
  };
  const input = { nonce, corrections: 1, planTest: PLAN_TEST };
  return { calls, checked, run: () => runBuild(input, ports), asks: () => asks };
}

describe("one attempt at building an issue", () => {
  it("keeps the work, then the answer, checks it, asks the person again, and saves", async () => {
    const world = new World();
    const one = worker(world);
    const end = await one.run();
    assert.deepEqual(one.calls, [
      ...["checkStop", "stored", "began", "ask", "commit", "secrets", "keep", "storeAnswer"],
      ...["check", "checkStop", "save", "close"],
    ]);
    assert.ok(end.kind === "saved");
    assert.deepEqual([end.commit, end.holds], ["files-1", [HOLD]]);
    assert.deepEqual(world.answer?.work, "work-1");
  });

  it("has one end for every way it can go, and saves in none of them", async () => {
    const nonce = "build_nonce_0001";
    const refusal = { kind: "halt", reason: "nobody" } as const;
    const bad: PlanTurn = { kind: "answer", text: "I am done!" };
    const failed = (transient: boolean): PlanTurn => ({ kind: "failed", reason: "x", transient });
    const table: readonly [string, Script, string, string | undefined, number][] = [
      ["blocked", { turns: [text(nonce, "blocked")] }, "not-built", undefined, 1],
      ["too large", { turns: [text(nonce, "too-large")] }, "not-built", undefined, 1],
      ["nothing to do", { turns: [text(nonce, "no-change")] }, "not-built", undefined, 1],
      ["twice unreadable", { turns: [bad, bad] }, "failed", "build-no-usable-answer", 2],
      ["no files", { turns: ["no-files"] }, "failed", "build-no-commit", 0],
      ["crash", { turns: [failed(false)] }, "failed", "build-agent-failed", 1],
      ["overload", { turns: [failed(true)] }, "interrupted", "build-agent-interrupted", 1],
      ["no agent", { turns: [{ kind: "refused", refusal }] }, "no-agent", undefined, 0],
      ["taken back at the start", { stops: ["label-gone"] }, "stopped", undefined, 0],
      ["taken back meanwhile", { turns: ["closed"] }, "stopped", undefined, 1],
      ["taken back at the end", { stops: [null, "hold"] }, "stopped", undefined, 1],
      ["a secret", { secrets: "found" }, "refused", "build-secret-found", 0],
      ["half a scan", { secrets: "incomplete" }, "refused", "build-scan-incomplete", 0],
      ["a huge patch", { keepTooLarge: true }, "refused", "build-work-too-large", 0],
      ["a huge result", { saveTooLarge: true }, "refused", "build-work-too-large", 1],
      ["checks", { checks: [AGAIN, AGAIN] }, "failed", "build-checks-failed", 2],
      [
        "checks nobody can read",
        { checks: [{ kind: "unread", code: "build-checks-unread" }] },
        ...(["unchecked", "build-checks-unread", 1] as const),
      ],
      [
        "policy",
        { checks: [{ kind: "refused", code: "build-policy-refused", rules: ["x"] }] },
        ...(["refused", "build-policy-refused", 1] as const),
      ],
    ];
    for (const [name, script, kind, code, kept] of table) {
      const world = new World();
      const one = worker(world, script);
      const end = await one.run();
      assert.deepEqual([end.kind, "code" in end ? end.code : undefined], [kind, code], name);
      assert.equal(world.kept.size, kept, `${name}: the work that was kept`);
      assert.equal(world.saved.size, 0, name);
      assert.equal(one.calls.at(-1), "close", name);
    }
  });

  it("stores nothing at all of work that holds a secret", async () => {
    const world = new World();
    await worker(world, { secrets: "found" }).run();
    await worker(world, { secrets: "incomplete" }).run();
    assert.deepEqual([world.answer, world.kept.size], [null, 0]);
  });

  it("keeps the end of an answer that is too long to be stored, where the result is", async () => {
    const world = new World();
    const good = text("build_nonce_0001");
    assert.ok(good.kind === "answer");
    const long: PlanTurn = { kind: "answer", text: "x".repeat(2_000_000) + good.text };
    assert.equal((await worker(world, { turns: [long] }).run()).kind, "saved");
    assert.ok((world.answer?.raw.length ?? 0) < 1_048_576);
  });

  it("remembers every agent that worked on it, also over corrections and a restart", async () => {
    const world = new World();
    const nonce = "build_nonce_0001";
    const by = (...runners: string[]): PlanTurn => {
      const turn = text(nonce);
      return turn.kind === "answer" ? { ...turn, runners } : turn;
    };
    const unread: BuildCheckResult = { kind: "unread", code: "build-checks-unread" };
    const turns = [by("agent-a", "agent-b"), by("agent-b", "agent-c")];
    assert.equal((await worker(world, { turns, checks: [AGAIN, unread] }).run()).kind, "unchecked");
    const end = await worker(world, { checks: [GOOD] }).run();
    assert.ok(end.kind === "saved");
    assert.deepEqual(end.runners, ["agent-a", "agent-b", "agent-c"]);
  });

  it("repairs an unreadable answer once in an attempt", async () => {
    const nonce = "build_nonce_0001";
    const bad: PlanTurn = { kind: "answer", text: "I am done!" };
    const one = worker(new World(), {
      turns: [bad, text(nonce), bad, text(nonce)],
      checks: [AGAIN, GOOD],
    });
    assert.deepEqual(await one.run(), { kind: "failed", code: "build-no-usable-answer" });
    assert.equal(one.asks(), 3);
  });

  it("pays for a limited number of turns, however often it is interrupted", async () => {
    const world = new World();
    const unread: BuildCheckResult = { kind: "unread", code: "build-checks-unread" };
    let paid = 0;
    const kinds: string[] = [];
    for (let run = 0; run < 5; run += 1) {
      const one = worker(world, { checks: run === 0 ? [unread] : [AGAIN, unread] });
      kinds.push((await one.run()).kind);
      paid += one.asks();
    }
    assert.deepEqual(kinds, ["unchecked", "unchecked", "failed", "failed", "failed"]);
    assert.equal(paid, 2, "one build and one correction");
  });

  it("notes every first turn before the agent starts, also one that a worker dies in", async () => {
    const world = new World();
    const at = (point: string): void => {
      if (point === "after ask") throw new Error("out of memory");
    };
    for (let run = 0; run < 3; run += 1) {
      await assert.rejects(worker(world, { at }).run(), /memory/u);
    }
    assert.equal(world.began, 3);
    await assert.rejects(worker(world, { paused: true }).run(), /paused/u);
    assert.equal(world.began, 3, "a pause begins nothing");
  });

  it("counts a turn that a worker died in, and none that a pause kept from starting", async () => {
    const world = new World();
    await worker(world, { checks: [{ kind: "unread", code: "build-checks-unread" }] }).run();
    const paused = worker(world, { checks: [AGAIN], paused: true });
    await assert.rejects(paused.run(), /paused/u);
    assert.equal(world.answer?.corrections, 0);
    const at = (point: string): void => {
      if (point === "before ask") throw new Error("worker gone");
    };
    await assert.rejects(worker(world, { checks: [AGAIN], at }).run(), /gone/u);
    assert.equal(world.answer.corrections, 1);
    assert.equal((await worker(world, { checks: [AGAIN] }).run()).kind, "failed");
  });

  it("spends nothing on a provider that is overloaded, for a first turn and for a correction", async () => {
    const world = new World();
    const end = await worker(world, { overloaded: true }).run();
    assert.deepEqual([end.kind, world.began, world.answer], ["interrupted", 0, null]);
    const again = [{ kind: "again", code: "build-checks-failed", tell: "1 failed" }] as const;
    const at = (point: string): void => {
      if (point === "after check") throw new Error("the worker died");
    };
    await assert.rejects(worker(world, { at }).run());
    const before = world.answer;
    assert.ok(before !== null);
    await worker(world, { checks: again, overloaded: true }).run();
    assert.deepEqual(world.answer, before, "the correction is still there to be made");
  });

  it("says that the base is gone, and not to try again", async () => {
    const gone: PlanTurn = { kind: "failed", reason: "base-moved", transient: true };
    assert.deepEqual(await worker(new World(), { turns: [gone] }).run(), { kind: "base-gone" });
  });

  it("checks the new commit after a correction, and saves that one", async () => {
    const world = new World();
    const one = worker(world, { checks: [AGAIN, GOOD] });
    const end = await one.run();
    assert.deepEqual(one.checked, ["files-1", "files-2"]);
    assert.ok(end.kind === "saved");
    assert.deepEqual([end.commit, [...world.saved]], ["files-2", ["files-2"]]);
  });

  it("uses a stored answer only with its own work", async () => {
    const world = new World();
    await worker(world, { checks: [{ kind: "unread", code: "build-checks-unread" }] }).run();
    const second = worker(world, {}, "build_nonce_0002");
    assert.equal((await second.run()).kind, "saved");
    assert.deepEqual([second.asks(), second.checked], [0, ["files-1"]]);

    world.kept.clear();
    const third = worker(world, {}, "build_nonce_0003");
    assert.equal((await third.run()).kind, "saved");
    assert.deepEqual([third.asks(), third.checked], [1, ["files-2"]]);
  });

  it("does nothing after an error but give the checkout back", async () => {
    const all = new Set(worker(new World()).calls);
    const script = { checks: [AGAIN, GOOD] };
    const whole = worker(new World(), script);
    await whole.run();
    whole.calls.forEach((name) => all.add(name));
    all.delete("close");
    for (const name of all) {
      const at = (point: string): void => {
        if (point === `before ${name}`) throw new Error("lease lost");
      };
      const one = worker(new World(), { ...script, at });
      await assert.rejects(one.run(), /lease lost/u, name);
      assert.deepEqual(one.calls.slice(-2), [name, "close"]);
    }
  });

  it("pays for one more turn at most and saves one result, wherever a worker dies", async () => {
    const script = { checks: [AGAIN, GOOD] };
    let points = 0;
    const whole = worker(new World(), { ...script, at: () => (points += 1) });
    await whole.run();
    const without = whole.asks();
    assert.ok(points > 20);
    for (let dies = 1; dies <= points; dies += 1) {
      const world = new World();
      let seen = 0;
      const at = (): void => {
        seen += 1;
        if (seen === dies) throw new Error("worker gone");
      };
      const first = worker(world, { ...script, at });
      await assert.rejects(first.run(), /worker gone/u);
      // What is good or bad is a property of the files: the first ones fail the checks.
      const second = worker(world, {}, "build_nonce_0002");
      assert.equal((await second.run()).kind, "saved", String(dies));
      assert.ok(first.asks() + second.asks() <= without + 1, String(dies));
      assert.equal(world.saved.size, 1, String(dies));
    }
  });
});
