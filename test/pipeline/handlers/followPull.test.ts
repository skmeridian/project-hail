import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildItemInsert, BuildItemPatch } from "../../../src/core/buildItems.js";
import type { JobKind } from "../../../src/core/types.js";
import type { ConsentReason } from "../../../src/pipeline/consent/types.js";
import { toldChanges } from "../../../src/pipeline/handlers/issueTalk.js";
import type { BuildSettings } from "../../../src/pipeline/handlers/ports.js";
import { formatIssueThreadKey } from "../../../src/util/threadKey.js";
import { BASE, MINUTE, setup } from "./buildLookFixture.js";

const COMMIT = "c".repeat(40);
const FACTS = {
  ...{ summary: "Made the change.", leftOut: [], rules: [], tests: [], holds: [], proof: null },
};
const NUMBER = 31;

class Died extends Error {}

/** An issue whose pull request is open. `dieAt` ends the worker at one of its writes. */
async function opened(
  over: Partial<BuildItemInsert> = {},
  build: Partial<BuildSettings> = {},
  patch: BuildItemPatch = {},
) {
  const s = await setup(build);
  const { host, clock } = s.w;
  s.issue(12);
  const { ref } = host.addPr({
    ...{ slug: "octo-org/widgets", number: NUMBER, headBranch: "hail/issue-12" },
    headSha: COMMIT,
  });
  await s.stands(12, {
    ...{ state: "opening", reason: "build-opening", planNumber: 1, planBase: BASE },
    ...{ planDigest: "d".repeat(64), branch: "hail/issue-12", marker: "m" },
    ...over,
  });
  const { revision } = await s.row(12);
  await s.items.compareAndSet(s.key(12), "opening", revision, "open", {
    ...{ reason: "build-open", pullNumber: NUMBER, pullState: "open", resultFacts: FACTS },
    ...{ nextTryAt: new Date(clock.now().getTime() + 30 * MINUTE), ...patch },
  });
  const life = { writes: 0, dieAt: 0, after: true, dead: false };
  const write = async <T>(make: () => Promise<T>): Promise<T> => {
    if (life.dead) throw new Died("dead");
    life.writes += 1;
    const last = life.writes === life.dieAt;
    if (last && !life.after) {
      life.dead = true;
      throw new Died("before the write");
    }
    const value = await make();
    if (last) {
      life.dead = true;
      throw new Died("after the write");
    }
    return value;
  };
  const move = s.items.compareAndSet.bind(s.items);
  Object.defineProperty(s.items, "compareAndSet", {
    value: (...args: Parameters<typeof move>) => write(() => move(...args)),
  });
  host.around = write;
  return {
    ...{ s, host, ref, life },
    /** The next worker: the job runs again, and then the regular look comes. */
    goesOn: async (looks = 3) => {
      life.dead = false;
      life.dieAt = 0;
      for (let count = 0; count < looks; count += 1) {
        clock.advance(31 * MINUTE);
        await s.look();
      }
    },
    said: () => s.said.map(({ reason }) => reason),
    /** An event of the pull request. Its reasons and the looks it asked for. */
    event: async (kind: JobKind) => {
      const { queued } = await s.w.run({
        ...{ kind, threadKey: `octo-org/widgets#${String(NUMBER)}` },
        ...{ dedupeKey: `event-${kind}`, payload: { action: kind.slice(3) } },
      });
      return queued.filter((job) => job.kind === "run.build-look");
    },
  };
}
type Opened = Awaited<ReturnType<typeof opened>>;

const threadOf = ({ s }: Opened): string => {
  const { forge, repoId } = s.key(12);
  return formatIssueThreadKey(forge, repoId, 12);
};

const ends: readonly {
  readonly name: string;
  readonly act: (t: Opened) => unknown;
  readonly over?: BuildItemPatch;
  readonly row: readonly [string, string, string | null];
  readonly said: readonly string[];
}[] = [
  {
    name: "merged",
    act: (t) => t.host.editPr(t.ref, { state: "merged" }),
    row: ["done", "build-merged", "full"],
    said: [],
  },
  {
    name: "merged with work left out",
    act: (t) => t.host.editPr(t.ref, { state: "merged" }),
    over: { resultFacts: { ...FACTS, leftOut: ["The second format."] } },
    row: ["done", "build-merged", "partial"],
    said: ["build-merged"],
  },
  {
    name: "merged elsewhere",
    act: (t) => t.host.editPr(t.ref, { state: "merged", baseBranch: "release" }),
    row: ["stopped", "build-merged-elsewhere", null],
    said: ["build-merged-elsewhere"],
  },
  {
    name: "closed",
    act: (t) => t.host.editPr(t.ref, { state: "closed" }),
    row: ["stopped", "build-pull-closed", null],
    said: ["build-pull-closed"],
  },
  {
    name: "gone",
    act: (t) => t.host.fail("prs.get", "not_found", { times: 1000 }),
    row: ["stopped", "build-pull-gone", null],
    said: ["build-pull-gone"],
  },
];

describe("following the pull request of a build", () => {
  it("comes back every 30 minutes while it is open, and says nothing", async () => {
    const t = await opened();
    await t.goesOn(4);
    const row = await t.s.row(12);
    assert.equal(row.state, "open");
    assert.equal(row.nextTryAt?.getTime(), t.s.w.clock.now().getTime() + 30 * MINUTE);
    assert.deepEqual(t.said(), []);
  });

  it("writes each end once and says it once, whichever write was the worker's last", async () => {
    for (const { name, act, over, row: expected, said } of ends) {
      const whole = await opened({}, {}, over);
      await act(whole);
      await whole.goesOn(1);
      const { writes } = whole.life;
      assert.ok(writes >= 1, name);
      for (let dieAt = 0; dieAt <= writes; dieAt += 1) {
        for (const after of [true, false]) {
          for (const enabled of [true, false]) {
            const t = await opened({}, { enabled }, over);
            await act(t);
            Object.assign(t.life, { dieAt, after });
            t.s.w.clock.advance(31 * MINUTE);
            await t.s.look();
            await t.goesOn();
            const row = await t.s.row(12);
            const at = `${name}, write ${String(dieAt)}, ${String(after)}, ${String(enabled)}`;
            assert.deepEqual([row.state, row.reason, row.completion], expected, at);
            assert.deepEqual(t.said(), said, at);
            // Only a closed one can come back, and the event of that can be lost.
            assert.equal(row.nextTryAt !== null, name === "closed", at);
          }
        }
      }
    }
  });

  it("ends nothing because something could not be read", async () => {
    const t = await opened();
    t.host.fail("prs.get", "not_found", { times: 1000 });
    t.host.fail("repo.defaultBranch", "not_found", { times: 1000 });
    await t.goesOn();
    assert.equal((await t.s.row(12)).state, "open");
    t.host.clearFailures();
    t.host.fail("prs.get", "transient", { times: 1000 });
    await t.goesOn();
    assert.equal((await t.s.row(12)).state, "open");
    t.host.clearFailures();
    await t.goesOn();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.unreadWaitAt], ["open", null]);
  });

  it("looks at once after an event, which may come twice or late", async () => {
    const t = await opened();
    t.host.editPr(t.ref, { state: "merged" });
    const looks = await t.event("pr.closed");
    assert.deepEqual(
      looks.map(({ threadKey }) => threadKey),
      [threadOf(t)],
    );
    await t.s.look();
    await t.s.look();
    assert.equal((await t.s.row(12)).state, "done");
    // An old event about a build that has ended changes nothing.
    await t.event("pr.closed");
    await t.s.look();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, row.reason, t.said()], ["done", "build-merged", []]);
  });

  it("asks for no look at the issue of another repository with the same number", async () => {
    const t = await opened();
    const row = await t.s.row(12);
    const { state, reason, branch, marker, pullNumber } = row;
    await t.s.items.insert({
      ...{ ...t.s.key(77), repoId: "another", state, reason, branch, marker, pullNumber },
    });
    t.host.editPr(t.ref, { state: "closed" });
    assert.deepEqual(
      (await t.event("pr.closed")).map(({ threadKey }) => threadKey),
      [threadOf(t)],
    );
  });

  it("says once that it goes on when a person closes the issue or takes the label off", async () => {
    for (const change of [
      { state: "closed" as const },
      { labels: { known: true as const, value: [] } },
    ]) {
      const t = await opened();
      t.s.issue(12, change);
      await t.s.look();
      assert.deepEqual(t.said(), [], "not at the first sight");
      const first = await t.s.row(12);
      assert.equal(first.nextTryAt?.getTime(), t.s.w.clock.now().getTime() + 5 * MINUTE);
      // A look that comes sooner does not count as the second one.
      t.s.w.clock.advance(MINUTE);
      await t.s.look();
      assert.deepEqual(t.said(), []);
      t.s.w.clock.advance(4 * MINUTE);
      await t.s.look();
      assert.deepEqual(t.said(), ["build-pull-goes-on"]);
      await t.goesOn();
      assert.deepEqual(t.said(), ["build-pull-goes-on"]);
      assert.equal((await t.s.row(12)).state, "open");
      assert.match(t.s.written().at(-1)?.body ?? "", /Hail goes on with #31\./u);
    }
  });

  it("says nothing when the merge closed the issue and is seen a little later", async () => {
    const t = await opened();
    t.s.issue(12, { state: "closed" });
    await t.s.look();
    t.host.editPr(t.ref, { state: "merged" });
    await t.goesOn();
    const row = await t.s.row(12);
    assert.deepEqual([row.state, t.said()], ["done", []]);
  });

  it("goes on when a person opens it again, without a new label", async () => {
    for (const enabled of [true, false]) {
      const t = await opened({}, { enabled });
      t.host.editPr(t.ref, { state: "closed" });
      await t.goesOn(1);
      assert.equal((await t.s.row(12)).state, "stopped");
      await t.goesOn(1);
      assert.equal((await t.s.row(12)).state, "stopped", "still closed");
      t.host.editPr(t.ref, { state: "open" });
      assert.equal((await t.event("pr.reopened")).length, 1);
      await t.s.look();
      const row = await t.s.row(12);
      assert.deepEqual([row.state, row.reason, row.pullState], ["open", "build-open", "open"]);
      // The event found no consent yet, so the work is started with the row.
      assert.deepEqual(
        t.s.next.map(({ kind, threadKey }) => [kind, threadKey]),
        [["pr.labeled", `octo-org/widgets#${String(NUMBER)}`]],
      );
      assert.ok(row.nextTryAt !== null);
      t.host.editPr(t.ref, { state: "merged" });
      await t.goesOn(1);
      assert.equal((await t.s.row(12)).state, "done");
    }
  });

  it("finds a reopening whose event was lost, for 14 days, and then leaves it", async () => {
    for (const enabled of [true, false]) {
      for (const state of ["open", "merged"] as const) {
        const t = await opened({}, { enabled });
        t.host.editPr(t.ref, { state: "closed" });
        await t.goesOn(1);
        const { nextTryAt } = await t.s.row(12);
        assert.equal(nextTryAt?.getTime(), t.s.w.clock.now().getTime() + 360 * MINUTE);
        // Opened again and merged before anybody looked: still a merge.
        t.host.editPr(t.ref, { state });
        t.s.w.clock.advance(361 * MINUTE);
        await t.s.look();
        if (state === "merged") await t.s.look();
        const row = await t.s.row(12);
        assert.equal(row.state, state === "open" ? "open" : "done", `${state}, ${String(enabled)}`);
        assert.deepEqual(t.said(), ["build-pull-closed"]);
      }
    }
    const t = await opened();
    t.host.editPr(t.ref, { state: "closed" });
    await t.goesOn(1);
    let looks = 0;
    for (; (await t.s.row(12)).nextTryAt !== null; looks += 1) {
      assert.ok(looks < 100, "it ends");
      t.s.w.clock.advance(361 * MINUTE);
      await t.s.look();
    }
    assert.equal(looks, 56);
  });

  it("asks a second time before a pull request that is not found ends anything", async () => {
    const t = await opened();
    t.host.fail("prs.get", "not_found", { times: 1 });
    await t.goesOn(1);
    const row = await t.s.row(12);
    assert.deepEqual([row.state, t.said()], ["open", []]);
    assert.equal(row.nextTryAt?.getTime(), t.s.w.clock.now().getTime() + 5 * MINUTE);
    await t.goesOn(1);
    assert.deepEqual([(await t.s.row(12)).state, (await t.s.row(12)).unreadWaitAt], ["open", null]);
  });

  it("says that it goes on, and goes on after a reopening, whichever write was the last", async () => {
    for (const reopens of [false, true]) {
      for (let dieAt = 1; dieAt <= 8; dieAt += 1) {
        for (const after of [true, false]) {
          const t = await opened(reopens ? { parentIssue: 5, part: 1 } : {});
          if (reopens) {
            await t.s.items.insert({
              ...t.s.key(5),
              state: "stopped",
              reason: "build-part-stopped",
            });
            t.host.editPr(t.ref, { state: "closed" });
            await t.goesOn(1);
            t.host.editPr(t.ref, { state: "open" });
          } else {
            t.s.issue(12, { state: "closed" });
            await t.goesOn(1);
          }
          Object.assign(t.life, { writes: 0, dieAt, after });
          t.s.w.clock.advance(31 * MINUTE);
          await t.s.look();
          await t.goesOn();
          const last = reopens ? "build-pull-reopened" : "build-pull-goes-on";
          const at = `${last}, write ${String(dieAt)}, ${String(after)}`;
          assert.deepEqual(t.said(), reopens ? ["build-pull-closed", last] : [last], at);
          const row = await t.s.row(12);
          assert.equal(row.state, reopens ? "stopped" : "open", at);
          if (reopens) assert.equal(row.nextTryAt, null, at);
        }
      }
    }
  });

  it("says once per head on the pull request that somebody else changed its branch", async () => {
    const run = async (dieAt: number, after: boolean) => {
      const t = await opened();
      let reason: ConsentReason = "foreign-commit";
      const judged = (): string => t.host.peekPr(t.ref).headSha;
      Object.assign(t.s.w.deps, {
        readConsent: () =>
          Promise.resolve({
            ...{ mode: "label", granted: false, authorTrusted: true, ownBuild: true, reason },
            ...(reason === "foreign-commit" ? { foreign: { head: judged(), by: "7044" } } : {}),
            detail: "an account that may not opt in changed the branch",
          }),
      });
      t.host.addAccount({ id: "7044", login: "stranger" });
      Object.assign(t.life, { dieAt, after });
      t.s.w.clock.advance(31 * MINUTE);
      await t.s.look();
      const { writes } = t.life;
      await t.goesOn();
      const told = (): string[] =>
        t.host.peekComments({ kind: "pr", ...t.ref }).map(({ body }) => body);
      const at = `write ${String(dieAt)}, ${String(after)}`;
      assert.equal(told().length, 1, at);
      assert.match(told()[0] ?? "", /take the label `bot` off and set it again/u);
      assert.match(told()[0] ?? "", /The account is `stranger` \(id `7044`\)\./u);
      assert.deepEqual([t.said(), (await t.s.row(12)).state], [[], "open"], at);
      const [comment] = t.host.peekComments({ kind: "pr", ...t.ref });
      assert.deepEqual(
        await toldChanges(t.s.w.deps.effects, `octo-org/widgets#${String(NUMBER)}`),
        [{ head: COMMIT, at: comment?.createdAt }],
        at,
      );
      t.host.pushHead(t.ref, "e".repeat(40));
      await t.goesOn();
      assert.equal(told().length, 2, at);
      reason = "opted-out";
      t.host.pushHead(t.ref, "f".repeat(40));
      await t.goesOn();
      assert.equal(told().length, 2, `${at}: nothing where a person said off`);
      return writes;
    };
    const writes = await run(0, true);
    assert.ok(writes > 1);
    for (let dieAt = 1; dieAt <= writes; dieAt += 1)
      for (const after of [true, false]) await run(dieAt, after);
  });

  /** A consent that names a change by somebody else at `head`. */
  const foreignAt = (t: Opened, head: string, by: string | null) => {
    const decision = {
      ...{ mode: "label", granted: false, authorTrusted: true, ownBuild: true },
      ...{ reason: "foreign-commit", foreign: { head, by } },
      detail: "a change of the branch names no account",
    };
    Object.assign(t.s.w.deps, { readConsent: () => Promise.resolve(decision) });
  };
  const told = (t: Opened): string[] =>
    t.host.peekComments({ kind: "pr", ...t.ref }).map(({ body }) => body);

  it("names the head that the consent was judged at, and says when nobody is named", async () => {
    const t = await opened();
    foreignAt(t, "e".repeat(40), null);
    await t.goesOn(1);
    const [text = "", ...more] = told(t);
    assert.deepEqual(more, []);
    assert.match(
      text,
      /at e{12}: a change of the branch names no account\. The code host names nobody/u,
    );
    const said = await toldChanges(t.s.w.deps.effects, `octo-org/widgets#${String(NUMBER)}`);
    assert.deepEqual(
      said.map(({ head }) => head),
      ["e".repeat(40)],
    );
  });

  it("comes at once with the event, also when the build has ended or building is off", async () => {
    for (const state of ["open", "stopped"] as const) {
      for (const enabled of [true, false]) {
        const t = await opened({}, { enabled });
        if (state === "stopped") {
          const row = await t.s.row(12);
          const patch = { reason: "build-opening-expired", nextTryAt: null };
          await t.s.items.compareAndSet(t.s.key(12), "open", row.revision, "stopped", patch);
        }
        foreignAt(t, COMMIT, "7044");
        const [look, ...others] = await t.event("pr.labeled");
        const at = `${state}, ${String(enabled)}`;
        assert.ok(look !== undefined, at);
        assert.deepEqual(others, [], at);
        await t.s.look();
        await t.s.look();
        assert.equal(told(t).length, 1, at);
        assert.match(told(t)[0] ?? "", /one whose name Hail could not read \(id `7044`\)/u);
        assert.equal((await t.s.row(12)).state, state, at);
      }
    }
  });

  it("does not bring back a split that ended because of the closing", async () => {
    for (const ended of [true, false]) {
      const t = await opened({ parentIssue: 5, part: 1 });
      await t.s.items.insert({
        ...{ ...t.s.key(5), state: ended ? "stopped" : "split", reason: "build-part-stopped" },
      });
      t.host.editPr(t.ref, { state: "closed" });
      const job = await t.s.look();
      assert.equal(job.reason, "build-pull-closed");
      t.host.editPr(t.ref, { state: "open" });
      await t.goesOn();
      const row = await t.s.row(12);
      assert.equal(row.state, ended ? "stopped" : "open");
      assert.deepEqual(
        t.said(),
        ended ? ["build-pull-closed", "build-pull-reopened"] : ["build-pull-closed"],
      );
    }
  });
});
