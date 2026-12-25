import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import type { JobKind } from "../../../src/core/types.js";
import type { GateDecision } from "../../../src/pipeline/gate/evaluate.js";
import { TURN_REASON, inMergeLine } from "../../../src/pipeline/ordering/mergeLine.js";
import type { MergeLineStore } from "../../../src/pipeline/ordering/mergeLine.js";
import type { MergeLinePolicy } from "../../../src/pipeline/ordering/turn.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { Blocker } from "../../../src/pipeline/types.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";

const HOUR = 3_600_000;
const POLICY: MergeLinePolicy = {
  order: "overlap",
  maxWaitMs: HOUR,
  ignores: (path) => path === "pnpm-lock.yaml",
};
const MERGE: GateDecision = { kind: "merge", head: "aaa" };

function blocked(kind: "park" | "refuse" | "skip" | "wait"): GateDecision {
  const blocker: Blocker = { predicate: "p", reason: "r", message: "m", stop: kind };
  return { kind, blocker, blockers: [blocker], notice: kind === "refuse" };
}
function routed(routeTo: JobKind): GateDecision {
  const blocker: Blocker = { predicate: "p", reason: "r", message: "m", stop: "route", routeTo };
  return { kind: "route", routeTo, blocker, blockers: [blocker], notice: false };
}

function world(policy: Partial<MergeLinePolicy> = {}, store?: MergeLineStore) {
  const clock = new FakeClock();
  const host = new FakeCodeHost();
  const log = new MemoryLogger();
  const line = new MemoryMergeLine(clock);
  const ask = (
    pull: PullRequest,
    paths: readonly string[] | null,
    decision: GateDecision = MERGE,
  ): Promise<GateDecision> =>
    inMergeLine(
      { store: store ?? line, policy: { ...POLICY, ...policy } },
      {
        threadKey: `${pull.ref.repo.slug}#${String(pull.ref.number)}`,
        host,
        pull,
        files:
          paths === null
            ? unreadable()
            : readable(paths.map((path) => ({ path, status: "modified" as const }))),
        now: clock.now(),
        log,
      },
      decision,
    );
  return { clock, host, log, line, ask };
}

function reasonOf(decision: GateDecision): string {
  return decision.kind === "merge" ? "merge" : decision.blocker.reason;
}

describe("the merge line", () => {
  it("lets the oldest ready pull request go first and holds an overlapping one", async () => {
    const { ask, host, clock } = world();
    const [first, second] = [host.addPr(), host.addPr()];
    // The higher number was ready first: readiness decides, not the number.
    assert.equal(await ask(second, ["src/a.ts", "src/b.ts"]), MERGE);
    clock.advance(10 * 60_000);
    const held = await ask(first, ["src/b.ts"]);
    assert.equal(held.kind, "wait");
    assert.equal(reasonOf(held), TURN_REASON);
    assert.ok(held.kind === "wait");
    assert.equal(held.blocker.expiresAt?.getTime(), clock.now().getTime() + HOUR - 10 * 60_000);
    assert.equal(await ask(second, ["src/a.ts", "src/b.ts"]), MERGE);
  });

  it("never delays pull requests that share no file, base branch or repository", async () => {
    const { ask, host } = world();
    await ask(host.addPr(), ["src/a.ts"]);
    assert.equal(await ask(host.addPr(), ["src/b.ts"]), MERGE);
    assert.equal(await ask(host.addPr({ baseBranch: "release" }), ["src/a.ts"]), MERGE);
    assert.equal(await ask(host.addPr({ slug: "octo-org/gadgets" }), ["src/a.ts"]), MERGE);
  });

  it("ignores an overlap on a regenerated lockfile alone", async () => {
    const { ask, host } = world();
    await ask(host.addPr(), ["pnpm-lock.yaml", "src/a.ts"]);
    assert.equal(await ask(host.addPr(), ["pnpm-lock.yaml", "src/b.ts"]), MERGE);
    assert.equal((await ask(host.addPr(), ["pnpm-lock.yaml", "src/a.ts"])).kind, "wait");
  });

  it("names a path that alone holds a pull request behind most others, once", async () => {
    const { ask, host, log } = world();
    const warnings = () => log.events.filter((e) => e.name === "merge-line.shared-path.warn");
    const registry = "src/registry.ts";
    for (const own of ["src/a.ts", "src/b.ts"]) await ask(host.addPr(), [own, registry]);
    await ask(host.addPr(), ["src/c.ts", registry]);
    assert.deepEqual(warnings(), [], "two ahead say nothing about the repository");
    const late = host.addPr();
    await ask(late, ["src/d.ts", registry]);
    await ask(late, ["src/d.ts", registry]);
    assert.deepEqual(
      warnings().map((entry) => entry.fields),
      [{ path: registry, alone: 3, ahead: 3 }],
    );
    // This one overlaps every other for a second reason as well.
    await ask(host.addPr(), ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", registry]);
    assert.equal(warnings().length, 1);
  });

  it("orders conflict resolution and branch updates like merges", async () => {
    const { ask, host } = world();
    await ask(host.addPr(), ["src/a.ts"], routed("run.resolve-conflict"));
    const later = host.addPr();
    for (const to of ["run.resolve-conflict", "run.update-branch"] as const) {
      assert.equal(reasonOf(await ask(later, ["src/a.ts"], routed(to))), TURN_REASON);
    }
  });

  it("goes on as soon as the one ahead is merged, closed or retargeted", async () => {
    for (const change of [
      { state: "merged" as const },
      { state: "closed" as const },
      { baseBranch: "release" },
    ]) {
      const { ask, host } = world();
      const first = host.addPr();
      const second = host.addPr();
      await ask(first, ["src/a.ts"]);
      assert.equal((await ask(second, ["src/a.ts"])).kind, "wait");
      host.addPr({ number: first.ref.number, ...change });
      assert.equal(await ask(second, ["src/a.ts"]), MERGE);
    }
  });

  it("keeps a place through checks and reviews, and gives it up for a fix or a person", async () => {
    const { ask, host, line } = world();
    const first = host.addPr();
    const second = host.addPr();
    for (const keeps of [blocked("wait"), routed("run.internal-review")]) {
      await ask(first, ["src/a.ts"]);
      assert.equal(await ask(first, ["src/a.ts"], keeps), keeps);
      assert.equal((await ask(second, ["src/a.ts"])).kind, "wait");
    }
    for (const leaves of [
      blocked("refuse"),
      blocked("park"),
      blocked("skip"),
      routed("run.fixer"),
    ]) {
      line.rows.clear();
      await ask(first, ["src/a.ts"]);
      assert.equal(await ask(first, ["src/a.ts"], leaves), leaves);
      assert.equal(await ask(second, ["src/a.ts"]), MERGE);
    }
  });

  it("treats an unreadable file list as overlapping, for a bounded time", async () => {
    const { ask, host, clock } = world();
    await ask(host.addPr(), null);
    const second = host.addPr();
    assert.equal((await ask(second, ["src/a.ts"])).kind, "wait");
    // It could not read whether the one ahead is still open: it waits, but not for ever.
    host.fail("reads", "transient");
    clock.advance(HOUR - 1);
    assert.equal((await ask(second, null)).kind, "wait");
    clock.advance(1);
    assert.equal(await ask(second, null), MERGE);
  });

  it("orders everything when serial and nothing when off", async () => {
    const serial = world({ order: "serial" });
    await serial.ask(serial.host.addPr(), ["src/a.ts"]);
    assert.equal((await serial.ask(serial.host.addPr(), ["src/b.ts"])).kind, "wait");
    const off = world({ order: "off" });
    await off.ask(off.host.addPr(), ["src/a.ts"]);
    assert.equal(await off.ask(off.host.addPr(), ["src/a.ts"]), MERGE);
    assert.equal(off.line.rows.size, 0);
  });

  it("goes ahead, and says so in the log, when the line cannot be read", async () => {
    const broken = () => Promise.reject(new Error("down"));
    const { ask, host, log } = world({}, { join: broken, leave: broken });
    assert.equal(await ask(host.addPr(), ["src/a.ts"]), MERGE);
    assert.deepEqual(log.names(), ["merge-line.unreadable"]);
  });
});
