import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ConsentGrant, ConsentPolicy, PullCommit } from "../../../src/forge/types.js";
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
const FOREIGN =
  "a commit is linked to an account other than the listed bot, or to none, so the opt-in does not count";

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
}

function scripted(policy: ConsentPolicy, initial: ReturnType<typeof pull>, script: Script = {}) {
  const box = {
    pull: initial,
    grant: script.grant === undefined ? grantBy("alice") : script.grant,
    review: script.review === undefined ? grantBy("alice") : script.review,
    commits: script.commits ?? ONLY_BOT,
  };
  const calls = { commits: 0, reviews: 0, labels: 0 };
  const store = new MemoryCommandConsentStore();
  const read = createConsentReader({
    ...listedCtx,
    policy,
    getPr: () => Promise.resolve(box.pull),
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
    const notAsked = scripted(REVIEWER, botPull());
    assert.equal((await notAsked.read(ref)).reason, "not-opted-in");
    assert.deepEqual([notAsked.calls.reviews, notAsked.calls.commits], [0, 0]);
    const person = scripted(LABEL, pull({ labels: ["bot"] }));
    assert.equal((await person.read(ref)).granted, true);
    assert.equal(person.calls.commits, 0);
    const humanReview = scripted(REVIEWER, pull({ requestedReviewers: [actor(BOT)] }));
    assert.equal((await humanReview.read(ref)).granted, true);
    assert.equal(humanReview.calls.reviews, 0);
  });

  it("keeps the opt-in across the bot's own commits and drops it when any other commit is linked", async () => {
    const run = scripted(LABEL, botPull({ labels: ["bot"] }), { commits: ONLY_BOT });
    assert.equal((await run.read(ref)).granted, true);
    run.box.commits = [commitOf(["9001"]), commitOf(["1003"])];
    const after = await run.read(ref);
    assert.equal(after.granted, false);
    assert.equal(after.reason, "foreign-commit");
    assert.equal(after.detail, FOREIGN);
    const before = await scripted(LABEL, botPull({ labels: ["bot"] }), {
      commits: [commitOf([])],
    }).read(ref);
    assert.equal(before.detail, FOREIGN);
    assert.equal(before.authorTrusted, true);
    assert.equal(toConsentState(before).note, FOREIGN);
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
    assert.equal(repoContentTrusted(forked, true), false);

    const branched = scripted(BRANCH, botPull({ headBranch: "feature/widget" }));
    const branch = await branched.read(ref);
    assert.equal(branch.granted, false);
    assert.equal(branch.reason, "not-opted-in");
    assert.equal(branch.detail, BRANCH_DETAIL);
    assert.equal(branched.calls.commits, 0);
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
