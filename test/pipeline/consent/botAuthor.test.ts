import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  BranchChange,
  BranchHistory,
  ConsentGrant,
  ConsentPolicy,
} from "../../../src/forge/types.js";
import type { PullCommit } from "../../../src/forge/types.js";
import type { PushRecord } from "../../../src/pipeline/consent/botPush.js";
import { deriveCommandConsent } from "../../../src/pipeline/consent/command.js";
import { evaluateConsent } from "../../../src/pipeline/consent/evaluate.js";
import { createConsentReader } from "../../../src/pipeline/consent/reader.js";
import {
  consentFactsFrom,
  repoContentTrusted,
  toConsentState,
} from "../../../src/pipeline/consent/types.js";
import type { ConsentContext } from "../../../src/pipeline/consent/types.js";
import { readable } from "../../../src/pipeline/types.js";
import { MemoryCommandConsentStore } from "../../fakes/commandConsentStore.js";
import {
  BOT,
  BUILDER,
  OTHER_BOT,
  THREAD,
  actor,
  comment,
  ctx,
  grantBy,
  pull,
  ref,
} from "./support.js";

const LABEL: ConsentPolicy = { mode: "label", label: "bot" };
const REVIEWER: ConsentPolicy = { mode: "reviewer" };
const COMMAND: ConsentPolicy = { mode: "command", on: "bot:on", off: "bot:off" };
const BRANCH: ConsentPolicy = { mode: "branch", pattern: "feature/**" };
const FORK = "the head is in a fork, and Hail works on a listed bot only in the same repository";
const BRANCH_DETAIL = "a branch name asks no person, and a pull request by a listed bot needs one";
const NO_RECORD =
  "this pull request has no record of that commit, and a name or an email never counts";
const ZERO = "0".repeat(40);

const listedCtx: ConsentContext = {
  ...ctx,
  isListedBotAuthor: (who) => who.id === "9001",
};

const botPull = (patch: Parameters<typeof pull>[0] = {}) =>
  pull({ author: actor(BUILDER), ...patch });

function commitOf(accountIds: readonly string[]): PullCommit {
  return {
    sha: "b".repeat(40),
    message: "work",
    parents: ["c".repeat(40)],
    accountIds,
    emails: [],
  };
}

const ONLY_BOT = [commitOf(["9001"]), commitOf(["9001"])];

interface Script {
  grant?: ConsentGrant | null;
  review?: ConsentGrant | null;
  commits?: readonly PullCommit[];
  commitsOf?: boolean;
  reviewRequestedBy?: boolean;
  /** False: the host cannot list who changed the branch. */
  branchChanges?: boolean;
  /** "throw": the record of a push cannot be read. */
  ownPushes?: "throw";
  records?: readonly PushRecord[];
  history?: BranchHistory | (() => BranchHistory | Promise<BranchHistory>);
}

/** A branch whose only recorded change is its creation, by the listed bot, at `head`. */
function createdByBot(head: string): BranchHistory {
  return {
    cutOff: false,
    changes: [
      {
        kind: "created",
        actorId: "9001",
        before: ZERO,
        after: head,
        at: "2026-01-01T00:00:00Z",
      },
    ],
  };
}

function scripted(policy: ConsentPolicy, initial: ReturnType<typeof pull>, script: Script = {}) {
  const box = {
    pull: initial,
    grant: script.grant === undefined ? grantBy("alice") : script.grant,
    review: script.review === undefined ? grantBy("alice") : script.review,
    commits: script.commits ?? ONLY_BOT,
    records: script.records ?? [],
    history: script.history,
  };
  const calls = { commits: 0, reviews: 0, labels: 0, activity: 0, pushes: 0 };
  const store = new MemoryCommandConsentStore();
  const read = createConsentReader({
    ...listedCtx,
    policy,
    getPr: () => Promise.resolve({ ...box.pull }),
    threadKeyOf: () => THREAD,
    commandStore: store,
    stopsOf: () => Promise.resolve([]),
    ...(script.reviewRequestedBy === false
      ? {}
      : {
          reviewRequestedBy: () => {
            calls.reviews += 1;
            return Promise.resolve(box.review);
          },
        }),
    labelAppliedBy: () => {
      calls.labels += 1;
      return Promise.resolve(box.grant);
    },
    ...(script.commitsOf === false
      ? {}
      : {
          commitsOf: () => {
            calls.commits += 1;
            return Promise.resolve(box.commits);
          },
        }),
    ...(script.branchChanges === false
      ? {}
      : {
          branchChanges: (pull) => {
            calls.activity += 1;
            const history = box.history ?? createdByBot(pull.headSha);
            return Promise.resolve(typeof history === "function" ? history() : history);
          },
        }),
    ...(script.ownPushes === "throw"
      ? {
          ownPushes: () => {
            calls.pushes += 1;
            return Promise.reject(new Error("the store could not be read"));
          },
        }
      : {
          ownPushes: () => {
            calls.pushes += 1;
            return Promise.resolve(box.records);
          },
        }),
  });
  return { box, calls, store, read };
}

async function onRecord(store: MemoryCommandConsentStore, by: string, id: string): Promise<void> {
  const generation = await store.markStale(THREAD);
  await store.set(
    THREAD,
    { threadKey: THREAD, state: "on", by, byId: id, commentId: "c1", at: "2026-01-02T00:00:00Z" },
    generation,
  );
}

describe("a listed bot is not a trusted author until a person opts the pull request in", () => {
  it("keeps today's answer when the list is empty, and does not read commits", async () => {
    const seen = { commits: 0 };
    const read = createConsentReader({
      ...ctx,
      policy: LABEL,
      getPr: () => Promise.resolve(botPull({ labels: ["bot"] })),
      threadKeyOf: () => THREAD,
      stopsOf: () => Promise.resolve([]),
      labelAppliedBy: () => Promise.resolve(grantBy("alice")),
      commitsOf: () => {
        seen.commits += 1;
        return Promise.resolve(ONLY_BOT);
      },
    });
    const decision = await read(ref);
    assert.equal(decision.reason, "author-untrusted");
    assert.equal(decision.authorTrusted, false);
    assert.equal(decision.listedBot, undefined);
    assert.equal(seen.commits, 0);
    const person = await scripted(LABEL, pull({ labels: ["bot"] })).read(ref);
    assert.equal(person.granted, true);
    assert.equal(person.listedBot, undefined);
  });

  it("grants each kind of opt-in from a person and refuses a bot or an unreadable account", async () => {
    const labelBy = async (grant: ConsentGrant | null) =>
      (await scripted(LABEL, botPull({ labels: ["bot"] }), { grant }).read(ref)).reason;
    assert.equal(await labelBy(grantBy("alice")), "granted");
    assert.equal(await labelBy(grantBy(BUILDER)), "granter-untrusted");
    assert.equal(
      await labelBy({
        actor: { login: OTHER_BOT, id: "9002", isBot: true },
        at: "2026-01-01T00:00:00Z",
      }),
      "granter-untrusted",
    );
    assert.equal(await labelBy(null), "granter-untrusted");
    assert.equal(
      await labelBy({ actor: { login: "ghost", id: "" }, at: "2026-01-01T00:00:00Z" }),
      "granter-untrusted",
    );
    // A trusted person the host does not flag as a bot still counts.
    assert.equal(
      await labelBy({ actor: { login: "alice", id: "1001" }, at: "2026-01-01T00:00:00Z" }),
      "granted",
    );

    const asked = botPull({ requestedReviewers: [actor(BOT)] });
    const reviewBy = async (review: ConsentGrant | null) =>
      (await scripted(REVIEWER, asked, { review }).read(ref)).reason;
    assert.equal(await reviewBy(grantBy("bob")), "granted");
    assert.equal(await reviewBy(grantBy(BUILDER)), "granter-untrusted");
    assert.equal(
      await reviewBy({
        actor: { login: OTHER_BOT, id: "9002", isBot: true },
        at: "2026-01-01T00:00:00Z",
      }),
      "granter-untrusted",
    );
    assert.equal(await reviewBy(null), "granter-untrusted");

    const commandBy = async (by: string, id: string) => {
      const run = scripted(COMMAND, botPull());
      await onRecord(run.store, by, id);
      return (await run.read(ref)).reason;
    };
    assert.equal(await commandBy("alice", "1001"), "granted");
    assert.equal(await commandBy(BUILDER, "9001"), "not-opted-in");
    assert.equal(await commandBy(OTHER_BOT, "9002"), "not-opted-in");
    assert.equal(await commandBy("ghost", ""), "not-opted-in");
  });

  it("does not read commits or who asked when the opt-in signal is absent, including for a person", async () => {
    const missing = scripted(LABEL, botPull());
    assert.equal((await missing.read(ref)).reason, "not-opted-in");
    assert.equal(missing.calls.commits, 0);
    assert.equal(missing.calls.activity, 0);
    assert.equal(missing.calls.pushes, 0);
    const notAsked = scripted(REVIEWER, botPull());
    assert.equal((await notAsked.read(ref)).reason, "not-opted-in");
    assert.deepEqual(
      [
        notAsked.calls.reviews,
        notAsked.calls.commits,
        notAsked.calls.activity,
        notAsked.calls.pushes,
      ],
      [0, 0, 0, 0],
    );
    const quiet = scripted(COMMAND, botPull());
    assert.equal((await quiet.read(ref)).reason, "not-opted-in");
    assert.equal(quiet.calls.activity, 0);
    assert.equal(quiet.calls.pushes, 0);
    const person = scripted(LABEL, pull({ labels: ["bot"] }));
    assert.equal((await person.read(ref)).granted, true);
    assert.equal(person.calls.commits, 0);
    assert.equal(person.calls.activity, 0);
    assert.equal(person.calls.pushes, 0);
    const humanReview = scripted(REVIEWER, pull({ requestedReviewers: [actor(BOT)] }));
    assert.equal((await humanReview.read(ref)).granted, true);
    assert.equal(humanReview.calls.reviews, 0);
    assert.equal(humanReview.calls.activity, 0);
  });

  it("keeps the opt-in across the bot's own commits and drops it when any other commit is linked", async () => {
    const run = scripted(LABEL, botPull({ labels: ["bot"] }), { commits: ONLY_BOT });
    assert.equal((await run.read(ref)).granted, true);
    const seen = run.calls.activity;
    run.box.commits = [commitOf(["9001"]), commitOf(["1003"])];
    const after = await run.read(ref);
    assert.equal(after.granted, false);
    assert.equal(after.reason, "foreign-commit");
    assert.equal(after.detail, NO_RECORD);
    assert.equal(
      run.calls.activity,
      seen,
      "a foreign commit is not followed by a read of the branch",
    );
    const before = await scripted(LABEL, botPull({ labels: ["bot"] }), {
      commits: [commitOf([])],
    }).read(ref);
    assert.equal(before.detail, NO_RECORD);
    assert.equal(before.authorTrusted, true);
    assert.equal(toConsentState(before).note, NO_RECORD);
  });

  it("is unreadable when the commits or the requester cannot be read, and never calls them for a fork or a branch", async () => {
    const noCommits = await scripted(LABEL, botPull({ labels: ["bot"] }), {
      commitsOf: false,
    }).read(ref);
    assert.equal(noCommits.reason, "unreadable");
    const noWho = await scripted(REVIEWER, botPull({ requestedReviewers: [actor(BOT)] }), {
      reviewRequestedBy: false,
    }).read(ref);
    assert.equal(noWho.reason, "unreadable");
    assert.match(noWho.detail ?? "", /who requested/u);

    const fork = scripted(LABEL, botPull({ labels: ["bot"], headIsFork: true }));
    const forked = await fork.read(ref);
    assert.equal(forked.reason, "not-opted-in");
    assert.equal(forked.detail, FORK);
    assert.equal(fork.calls.commits, 0);
    assert.equal(fork.calls.activity, 0);
    assert.equal(repoContentTrusted(forked, true), false);

    const branched = scripted(BRANCH, botPull({ headBranch: "feature/widget" }));
    const branch = await branched.read(ref);
    assert.equal(branch.granted, false);
    assert.equal(branch.reason, "not-opted-in");
    assert.equal(branch.detail, BRANCH_DETAIL);
    assert.equal(branched.calls.commits, 0);
    assert.equal(branched.calls.activity, 0);
    assert.equal(toConsentState(branch).authorTrusted, true);
  });

  it("ignores the listed bot's own bot:on", () => {
    const { record } = deriveCommandConsent(
      COMMAND,
      THREAD,
      [comment(BUILDER, "bot:on")],
      listedCtx,
    );
    assert.equal(record, null);
    const person = deriveCommandConsent(COMMAND, THREAD, [comment("alice", "bot:on")], listedCtx);
    assert.equal(person.record?.byId, "1001");
  });

  it("may be worked on and still lends no trust to the checkout", () => {
    const facts = consentFactsFrom(readable(botPull()));
    const decided = evaluateConsent(LABEL, facts, listedCtx);
    assert.equal(decided.authorTrusted, true);
    assert.equal(decided.listedBot, true);
    assert.equal(decided.reason, "not-opted-in");
    assert.equal(repoContentTrusted(decided), false);
    assert.equal(repoContentTrusted({ authorTrusted: true }), true);
  });
});

const SHADOW_RECORD =
  "the only record of that commit was written in shadow mode and the commit was never pushed";
const RECORD_BAD = "Hail's record of a push could not be read";
const LATE = "the changes of the branch do not reach its head yet";
const CUT_OFF = "the changes of the branch were cut off before the branch was created";
const NO_CREATED = "the changes of the branch have no record of the branch being created";
const GAP = "the changes of the branch do not follow one another";
const MISSING_ACTOR = "a change of the branch names no account";
const OTHER_KIND = "a change of the branch is of a kind that does not count";
const MERGE_KIND = "a change of the branch is a merge the code host made";
const HAIL_NO_RECORD =
  "a change of the branch was made by Hail without a record of that commit on this pull request";
const SOMEBODY = "a change of the branch was made by an account other than the listed bot";
const NO_HOST = "the code host cannot list the changes of a branch";
const HEAD_MOVED = "the head moved while the changes of the branch were read";

function id(digit: string): string {
  return digit.repeat(40);
}

function commitAt(
  sha: string,
  accountIds: readonly string[],
  emails: readonly string[] = [],
): PullCommit {
  return { sha, message: "work", parents: [id("c")], accountIds, emails };
}

function change(over: {
  readonly kind: BranchChange["kind"];
  readonly before: string;
  readonly after: string;
  readonly actorId?: string;
}): BranchChange {
  return {
    kind: over.kind,
    before: over.before,
    after: over.after,
    at: "2026-01-01T00:00:00Z",
    ...(over.actorId === undefined ? {} : { actorId: over.actorId }),
  };
}

function chain(changes: readonly BranchChange[], cutOff = false): BranchHistory {
  return { changes, cutOff };
}

function recorded(head: string, over: Partial<PushRecord> = {}): PushRecord {
  return {
    threadKey: over.threadKey ?? THREAD,
    kind: over.kind ?? "fix-author",
    head,
    state: over.state ?? "confirmed",
    detail: over.detail === undefined ? { runners: ["alpha"], startHead: id("c") } : over.detail,
  };
}

describe("a listed bot's opt-in counts Hail's commits by id and who pushed the branch", () => {
  it("keeps the opt-in for a fix by Hail of two commits, and an older record vouches for its head only", async () => {
    const first = id("d");
    const head = id("e");
    const start = id("1");
    const hail = (after: string, before: string): BranchChange =>
      change({ kind: "pushed", actorId: "4100", before, after });
    const run = scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      commits: [
        commitAt(first, ["4100"], ["hail-bot@example.invalid"]),
        commitAt(head, [], ["hail-bot@example.invalid"]),
      ],
      records: [
        recorded(head, {
          detail: { runners: ["alpha"], startHead: start, commits: [head, first] },
        }),
      ],
      history: chain([
        hail(head, first),
        hail(first, start),
        change({ kind: "created", actorId: "9001", before: ZERO, after: start }),
      ]),
    });
    assert.equal((await run.read(ref)).granted, true);
    const seen = run.calls.activity;
    run.box.records = [recorded(head, { detail: { runners: ["alpha"], startHead: start } })];
    const older = await run.read(ref);
    assert.equal(older.reason, "foreign-commit");
    assert.equal(older.detail, NO_RECORD);
    assert.equal(run.calls.activity, seen);
  });

  it("ends the opt-in when a commit carries Hail's name and email and no record of its id", async () => {
    const run = scripted(LABEL, botPull({ labels: ["bot"] }), {
      commits: [commitAt(id("b"), ["4100"], ["hail-bot@example.invalid"])],
    });
    const decision = await run.read(ref);
    assert.equal(decision.reason, "foreign-commit");
    assert.equal(decision.detail, NO_RECORD);
    assert.equal(run.calls.activity, 0);
  });

  it("does not accept a record that belongs to another pull request", async () => {
    const sha = id("b");
    const run = scripted(LABEL, botPull({ labels: ["bot"] }), {
      commits: [commitAt(sha, ["4100"])],
      records: [recorded(sha, { threadKey: "octo-org/widgets#8" })],
    });
    const decision = await run.read(ref);
    assert.equal(decision.reason, "foreign-commit");
    assert.equal(decision.detail, NO_RECORD);
    assert.equal(run.calls.activity, 0);
  });

  it("does not accept a record written in shadow mode", async () => {
    const sha = id("b");
    const run = scripted(LABEL, botPull({ labels: ["bot"] }), {
      commits: [commitAt(sha, ["4100"], ["hail-bot@example.invalid"])],
      records: [
        recorded(sha, {
          detail: { runners: ["alpha"], startHead: id("c"), shadow: true, commits: [sha] },
        }),
      ],
    });
    const decision = await run.read(ref);
    assert.equal(decision.reason, "foreign-commit");
    assert.equal(decision.detail, SHADOW_RECORD);
    assert.equal(run.calls.activity, 0);
  });

  it("keeps the opt-in for a merge of the base that Hail recorded", async () => {
    const merge = id("e");
    const start = id("1");
    const base = id("b");
    const run = scripted(LABEL, botPull({ labels: ["bot"], headSha: merge }), {
      commits: [
        {
          sha: merge,
          message: "merge the base",
          parents: [start, base],
          accountIds: ["4100"],
          emails: [],
        },
      ],
      records: [
        recorded(merge, {
          kind: "update-push",
          detail: { from: start, base },
        }),
      ],
      history: chain([
        change({ kind: "pushed", actorId: "4100", before: start, after: merge }),
        change({ kind: "created", actorId: "9001", before: ZERO, after: start }),
      ]),
    });
    assert.equal((await run.read(ref)).granted, true);
  });

  it("is unreadable when Hail's record cannot be read, and not foreign", async () => {
    const thrown = scripted(LABEL, botPull({ labels: ["bot"] }), {
      ownPushes: "throw",
      commits: [commitAt(id("b"), ["4100"])],
    });
    const failed = await thrown.read(ref);
    assert.equal(failed.reason, "unreadable");
    assert.equal(failed.detail, RECORD_BAD);
    assert.equal(thrown.calls.activity, 0);
    assert.equal(thrown.calls.pushes, 1);

    const sha = id("b");
    const malformed = scripted(LABEL, botPull({ labels: ["bot"] }), {
      commits: [commitAt(sha, ["4100"])],
      records: [recorded(sha, { detail: { commits: ["not-a-sha"] } })],
    });
    const unread = await malformed.read(ref);
    assert.equal(unread.reason, "unreadable");
    assert.equal(unread.detail, RECORD_BAD);
    assert.equal(malformed.calls.activity, 0);
  });

  it("keeps the opt-in when a force push by the listed bot drops Hail's commit", async () => {
    const hail = id("2");
    const head = id("3");
    const start = id("1");
    const run = scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      commits: [commitAt(head, ["9001"])],
      records: [recorded(hail)],
      history: chain([
        change({ kind: "force-pushed", actorId: "9001", before: hail, after: head }),
        change({ kind: "pushed", actorId: "4100", before: start, after: hail }),
        change({ kind: "created", actorId: "9001", before: ZERO, after: start }),
      ]),
    });
    assert.equal((await run.read(ref)).granted, true);
    assert.equal(run.calls.activity, 1);
    assert.equal(run.calls.pushes, 1);
  });

  it("ends the opt-in when somebody else pushed a commit the host links to the bot", async () => {
    const head = id("a");
    const start = id("1");
    const run = scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: chain([
        change({ kind: "pushed", actorId: "1001", before: start, after: head }),
        change({ kind: "created", actorId: "9001", before: ZERO, after: start }),
      ]),
    });
    const decision = await run.read(ref);
    assert.equal(decision.reason, "foreign-commit");
    assert.equal(decision.detail, SOMEBODY);
    assert.equal(run.calls.pushes, 0);
  });

  it("ends the opt-in when Hail pushed and this pull request has no record of that commit", async () => {
    const head = id("a");
    const start = id("1");
    const run = scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: chain([
        change({ kind: "pushed", actorId: "4100", before: start, after: head }),
        change({ kind: "created", actorId: "9001", before: ZERO, after: start }),
      ]),
    });
    const decision = await run.read(ref);
    assert.equal(decision.reason, "foreign-commit");
    assert.equal(decision.detail, HAIL_NO_RECORD);
    assert.equal(run.calls.pushes, 1);
  });

  it("ends the opt-in on a gap, a missing account, an unknown kind or a merge", async () => {
    const head = id("a");
    const start = id("1");
    const created = change({ kind: "created", actorId: "9001", before: ZERO, after: start });
    const ask = async (changes: readonly BranchChange[]): Promise<string | undefined> =>
      (
        await scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
          history: chain(changes),
        }).read(ref)
      ).detail;
    assert.equal(
      await ask([
        change({ kind: "pushed", actorId: "9001", before: id("9"), after: head }),
        created,
      ]),
      GAP,
    );
    assert.equal(
      await ask([change({ kind: "pushed", before: start, after: head }), created]),
      MISSING_ACTOR,
    );
    assert.equal(
      await ask([change({ kind: "other", actorId: "9001", before: start, after: head }), created]),
      OTHER_KIND,
    );
    assert.equal(
      await ask([change({ kind: "merge", actorId: "9001", before: start, after: head }), created]),
      MERGE_KIND,
    );
  });

  it("asks again when the list is late, and grants once the list reaches the head", async () => {
    const head = id("a");
    let reads = 0;
    const run = scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: () => {
        reads += 1;
        return reads === 1
          ? chain([change({ kind: "pushed", actorId: "9001", before: ZERO, after: id("e") })], true)
          : createdByBot(head);
      },
    });
    const late = await run.read(ref);
    assert.equal(late.reason, "unreadable");
    assert.equal(late.passing, true);
    assert.equal(late.detail, LATE);
    assert.notEqual(late.reason, "foreign-commit");
    assert.equal((await run.read(ref)).granted, true);

    const empty = await scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: chain([]),
    }).read(ref);
    assert.equal(empty.reason, "unreadable");
    assert.equal(empty.passing, true);
    assert.equal(empty.detail, LATE);
  });

  it("asks again when the head moves while the branch history is read", async () => {
    const run = scripted(LABEL, botPull({ labels: ["bot"] }));
    const first = run.box.pull.headSha;
    run.box.history = () => {
      run.box.pull = { ...run.box.pull, headSha: id("e") };
      return createdByBot(first);
    };
    const moved = await run.read(ref);
    assert.equal(moved.reason, "unreadable");
    assert.equal(moved.passing, true);
    assert.equal(moved.detail, HEAD_MOVED);
  });

  it("ends the opt-in when the list was cut off, and when it never shows the branch being created", async () => {
    const head = id("a");
    const start = id("1");
    const pushed = change({ kind: "pushed", actorId: "9001", before: start, after: head });
    const cut = await scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: chain([pushed], true),
    }).read(ref);
    assert.equal(cut.reason, "foreign-commit");
    assert.equal(cut.detail, CUT_OFF);
    const none = await scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: chain([pushed]),
    }).read(ref);
    assert.equal(none.reason, "foreign-commit");
    assert.equal(none.detail, NO_CREATED);
  });

  it("is unreadable when the host cannot list who changed the branch", async () => {
    const run = scripted(LABEL, botPull({ labels: ["bot"] }), { branchChanges: false });
    const decision = await run.read(ref);
    assert.equal(decision.reason, "unreadable");
    assert.equal(decision.lasting, true);
    assert.equal(decision.detail, NO_HOST);
    assert.equal(run.calls.activity, 0);
  });

  it("treats a renamed branch as a new list that starts at its head", async () => {
    // Earlier pushes are not in that list: the only entry is the creation at the head.
    const head = id("a");
    const kept = scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: createdByBot(head),
    });
    assert.equal((await kept.read(ref)).granted, true);
    assert.equal(kept.calls.activity, 1);
    const renamed = await scripted(LABEL, botPull({ labels: ["bot"], headSha: head }), {
      history: chain([change({ kind: "created", actorId: "1001", before: ZERO, after: head })]),
    }).read(ref);
    assert.equal(renamed.reason, "foreign-commit");
    assert.equal(renamed.detail, SOMEBODY);
  });
});
