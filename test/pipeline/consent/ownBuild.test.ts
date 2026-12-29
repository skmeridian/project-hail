import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildItem } from "../../../src/core/buildItems.js";
import type {
  BranchChange,
  ConsentGrant,
  ConsentPolicy,
  PullRequest,
} from "../../../src/forge/types.js";
import type { PushRecord } from "../../../src/pipeline/consent/botPush.js";
import { ownBuildOf } from "../../../src/pipeline/consent/ownBuild.js";
import type { OwnBuild } from "../../../src/pipeline/consent/ownBuild.js";
import { createConsentReader } from "../../../src/pipeline/consent/reader.js";
import type { OffStop } from "../../../src/pipeline/consent/stops.js";
import { repoContentTrusted } from "../../../src/pipeline/consent/types.js";
import type { CommandConsentRecord } from "../../../src/pipeline/consent/types.js";
import { MemoryCommandConsentStore } from "../../fakes/commandConsentStore.js";
import { BOT, OTHER_BOT, THREAD, actor, ctx, grantBy, pull } from "./support.js";

const LABEL: ConsentPolicy = { mode: "label", label: "bot" };
const COMMAND: ConsentPolicy = { mode: "command", on: "bot:on", off: "bot:off" };
const [BUILT, FIXED, FOREIGN] = ["a", "b", "f"].map((c) => c.repeat(40)) as [
  string,
  string,
  string,
];
const ZERO = "0".repeat(40);
const HAIL = "4100";
const ALICE = "1001";
const BUILD: OwnBuild = {
  branch: "hail/issue-3",
  issue: { optedBy: ALICE, at: "2026-01-01T08:00:00.000Z" },
  told: [],
};

const change = (
  before: string,
  after: string,
  actorId: string | undefined,
  hour: number,
  kind: BranchChange["kind"] = "pushed",
): BranchChange => ({
  ...{ kind, before, after, at: `2026-01-01T${String(hour).padStart(2, "0")}:00:00Z` },
  ...(actorId === undefined ? {} : { actorId }),
});
const CREATED = change(ZERO, BUILT, HAIL, 9, "created");

const record = (head: string, more: Partial<PushRecord> = {}): PushRecord => ({
  ...{ threadKey: THREAD, kind: "fix-author", head, state: "confirmed" },
  ...{ detail: { runners: ["agent-a"], commits: [head] } },
  ...more,
});

interface World {
  policy?: ConsentPolicy;
  pull?: Partial<PullRequest>;
  build?: OwnBuild | null | "throw";
  grant?: ConsentGrant | null;
  changes?: readonly BranchChange[];
  records?: readonly PushRecord[];
  stops?: readonly OffStop[];
  command?: CommandConsentRecord;
  /** Accounts that may opt in by their role; "throw": it cannot be read. */
  roles?: readonly string[] | "throw";
}

async function decide(world: World = {}) {
  const store = new MemoryCommandConsentStore();
  if (world.command !== undefined)
    await store.set(THREAD, world.command, await store.markStale(THREAD));
  const now = pull({
    ...{ author: actor(BOT), headBranch: BUILD.branch, headSha: BUILT, labels: ["bot"] },
    ...world.pull,
  });
  return createConsentReader({
    ...ctx,
    policy: world.policy ?? LABEL,
    getPr: () => Promise.resolve(now),
    threadKeyOf: () => THREAD,
    commandStore: store,
    stopsOf: () => Promise.resolve(world.stops ?? []),
    labelAppliedBy: () => Promise.resolve(world.grant === undefined ? grantBy(BOT) : world.grant),
    branchChanges: () => Promise.resolve({ cutOff: false, changes: world.changes ?? [CREATED] }),
    ownPushes: () => Promise.resolve(world.records ?? [record(BUILT)]),
    ownBuildOf: () =>
      world.build === "throw"
        ? Promise.reject(new Error("no database"))
        : Promise.resolve(world.build === undefined ? BUILD : world.build),
    optInByRole: (_, who) =>
      world.roles === "throw"
        ? Promise.reject(new Error("no answer"))
        : Promise.resolve((world.roles ?? []).includes(who.id)),
  })(now.ref);
}

const reasonOf = async (world: World): Promise<string> => (await decide(world)).reason;
const byAlice = (at: string): ConsentGrant => ({ ...grantBy("alice"), at });

describe("consent on a pull request that Hail built", () => {
  it("stands on the word of the person who opted the issue in, and trusts nothing in it", async () => {
    const decision = await decide();
    assert.deepEqual(decision, {
      ...{ mode: "label", granted: true, authorTrusted: true, ownBuild: true, reason: "granted" },
    });
    assert.equal(repoContentTrusted(decision), false);
  });

  it("is a stranger's without a build behind it, from a fork or on another branch", async () => {
    for (const world of [
      { build: null },
      { pull: { headIsFork: true } },
      { pull: { headBranch: "hail/issue-4" } },
    ] satisfies World[]) {
      const decision = await decide(world);
      assert.equal(decision.reason, "author-untrusted");
      assert.equal(decision.authorTrusted, false);
    }
  });

  it("never takes a build for the pull request of somebody else", async () => {
    assert.equal(await reasonOf({ pull: { author: actor("mallory") } }), "author-untrusted");
    assert.equal(await reasonOf({ pull: { author: actor(OTHER_BOT) } }), "author-untrusted");
  });

  it("ends with the label, with a label set by nobody who may, and with the person's role", async () => {
    assert.equal(await reasonOf({ pull: { labels: [] } }), "not-opted-in");
    for (const grant of [grantBy("mallory"), grantBy(OTHER_BOT), null])
      assert.equal(await reasonOf({ grant }), "granter-untrusted");
    const left = { ...BUILD, issue: { optedBy: "1999", at: "2026-01-01T08:00:00.000Z" } };
    assert.equal(await reasonOf({ build: left }), "granter-untrusted");
    assert.equal(await reasonOf({ build: left, roles: ["1999"] }), "granted");
    assert.equal(await reasonOf({ build: left, roles: "throw" }), "unreadable");
    assert.equal(await reasonOf({ build: "throw" }), "unreadable");
  });

  it("keeps an `off` until a person sets the label again", async () => {
    const stops = [{ saidAt: new Date("2026-01-01T10:00:00Z") }];
    assert.equal(await reasonOf({ stops }), "opted-out");
    // Hail's own label is no answer to it, whenever it was set.
    const own = { ...grantBy(BOT), at: "2026-01-01T12:00:00Z" };
    assert.equal(await reasonOf({ stops, grant: own }), "opted-out");
    assert.equal(await reasonOf({ stops, grant: byAlice("2026-01-01T09:30:00Z") }), "opted-out");
    assert.equal(await reasonOf({ stops, grant: byAlice("2026-01-01T11:00:00Z") }), "granted");
  });

  it("goes by commands where they are the opt-in", async () => {
    const said = (state: "on" | "off", byId = ALICE): CommandConsentRecord => ({
      ...{ threadKey: THREAD, state, by: "x", byId, commentId: "c1", at: "2026-01-01T10:00:00Z" },
    });
    assert.equal(await reasonOf({ policy: COMMAND }), "granted");
    assert.equal(await reasonOf({ policy: COMMAND, command: said("off") }), "opted-out");
    assert.equal(await reasonOf({ policy: COMMAND, command: said("on") }), "granted");
    assert.equal(
      await reasonOf({ policy: COMMAND, command: said("on", "1666") }),
      "granter-untrusted",
    );
  });

  it("takes Hail's recorded pushes and those of people who may opt in, whoever a commit names", async () => {
    const at = (headSha: string, ...changes: BranchChange[]): World => ({
      ...{ pull: { headSha }, changes: [...changes, CREATED] },
    });
    const own = at(FIXED, change(BUILT, FIXED, HAIL, 10));
    assert.equal(await reasonOf({ ...own, records: [record(BUILT), record(FIXED)] }), "granted");
    assert.equal(await reasonOf(own), "foreign-commit", "Hail has no record of it");
    const shadow = record(FIXED, { detail: { shadow: true, commits: [FIXED] } });
    assert.equal(await reasonOf({ ...own, records: [record(BUILT), shadow] }), "foreign-commit");
    const update = record(FIXED, { kind: "update-push", detail: {} });
    assert.equal(await reasonOf({ ...own, records: [record(BUILT), update] }), "granted");

    assert.equal(await reasonOf(at(FIXED, change(BUILT, FIXED, "1003", 10, "merge"))), "granted");
    const byRole = at(FOREIGN, change(BUILT, FOREIGN, "1777", 10));
    assert.equal(await reasonOf(byRole), "foreign-commit");
    assert.equal(await reasonOf({ ...byRole, roles: ["1777"] }), "granted");
    assert.equal(await reasonOf({ ...byRole, roles: "throw" }), "unreadable");
    const nobody = await decide(at(FOREIGN, change(BUILT, FOREIGN, undefined, 10)));
    assert.deepEqual([nobody.reason, nobody.foreign?.by], ["foreign-commit", null]);
    // A record that was damaged says nothing about whose the commit is.
    const damaged = record(BUILT, { detail: { commits: "all" } });
    assert.equal(await reasonOf({ records: [damaged] }), "unreadable");
  });

  it("does not forget a foreign push that lies under a later good one", async () => {
    const world: World = {
      pull: { headSha: FIXED },
      records: [record(BUILT), record(FIXED)],
      changes: [change(FOREIGN, FIXED, HAIL, 11), change(BUILT, FOREIGN, "1666", 10), CREATED],
    };
    const { reason, foreign } = await decide(world);
    assert.equal(reason, "foreign-commit");
    assert.deepEqual(foreign, { head: FIXED, by: "1666" }, "who pushed, at the head that was read");
  });

  it("lets a person's label cover the head that the notice before it named, and nothing after", async () => {
    const world = (label: string, more: World = {}): World => ({
      pull: { headSha: FOREIGN },
      changes: [change(BUILT, FOREIGN, "1666", 10), CREATED],
      build: { ...BUILD, told: [{ head: FOREIGN, at: "2026-01-01T11:00:00Z" }] },
      grant: byAlice(label),
      ...more,
    });
    const [before, same, after] = ["10:30:00", "11:00:00", "12:00:00"].map(
      (time) => `2026-01-01T${time}Z`,
    ) as [string, string, string];
    assert.equal(await reasonOf(world(after)), "granted");
    assert.equal(await reasonOf(world(before)), "foreign-commit", "after the push, not told yet");
    assert.equal(await reasonOf(world(same)), "foreign-commit", "the same second");
    assert.equal(await reasonOf(world(after, { build: BUILD })), "foreign-commit", "no notice");
    const hail = { ...grantBy(BOT), at: after };
    assert.equal(await reasonOf(world(after, { grant: hail })), "foreign-commit");
    // Somebody pushed between the notice and the label.
    const late: World = {
      pull: { headSha: FIXED },
      changes: [change(FOREIGN, FIXED, "1666", 11), change(BUILT, FOREIGN, "1666", 10), CREATED],
    };
    assert.equal(await reasonOf(world(after, late)), "foreign-commit");
    // Hail goes on after the label: its own push on top does not take it back.
    const fixed = { pull: { headSha: FIXED }, records: [record(BUILT), record(FIXED)] };
    const [, ...older] = late.changes ?? [];
    const changes = [change(FOREIGN, FIXED, HAIL, 13), ...older];
    assert.equal(await reasonOf(world(after, { ...fixed, changes })), "granted");
  });

  it("goes only by a person's own opt-in there when the build has ended", async () => {
    const ended = { ...BUILD, issue: null };
    assert.equal(await reasonOf({ build: ended }), "not-opted-in");
    assert.equal(await reasonOf({ build: ended, policy: COMMAND }), "not-opted-in");
    assert.equal(await reasonOf({ build: ended, grant: grantBy("alice") }), "granted");
    assert.equal(await reasonOf({ build: ended, grant: grantBy("mallory") }), "granter-untrusted");
  });

  it("waits for a list that is late, and refuses one with a hole", async () => {
    assert.equal(await reasonOf({ pull: { headSha: FIXED } }), "unreadable");
    assert.equal(await reasonOf({ changes: [] }), "unreadable");
    const top = change(BUILT, FIXED, "1003", 10);
    assert.equal(await reasonOf({ pull: { headSha: FIXED }, changes: [top] }), "foreign-commit");
    const other = change(ZERO, FOREIGN, HAIL, 9, "created");
    assert.equal(
      await reasonOf({ pull: { headSha: FIXED }, changes: [top, other] }),
      "foreign-commit",
    );
  });
});

describe("the build behind a pull request", () => {
  const row = (patch: Partial<BuildItem>): BuildItem =>
    ({
      ...{ repoId: "77", state: "open", branch: BUILD.branch, optedBy: ALICE },
      ...{ optedAt: new Date("2026-01-01T08:00:00Z"), ...patch },
    }) as BuildItem;
  const find = (...rows: BuildItem[]) =>
    ownBuildOf(
      {
        items: { byPullNumber: () => Promise.resolve(rows) },
        stableId: () => Promise.resolve("77"),
        toldOf: () => Promise.resolve([]),
      },
      pull(),
    );

  it("is the row of this very repository, and lends its opt-in only while it is open", async () => {
    assert.deepEqual(await find(row({ repoId: "78" }), row({})), BUILD);
    assert.deepEqual(await find(row({ state: "stopped" })), { ...BUILD, issue: null });
    for (const none of [{ repoId: "78" }, { state: "opening" }, { state: "done" }] as const)
      assert.equal(await find(row(none)), null);
    assert.equal(await find(row({ optedBy: null })), null);
    assert.equal(await find(), null);
  });
});
