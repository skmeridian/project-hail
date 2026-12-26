/** The same run on the fake code host the tests use, behind the same write guard. */
import type { Logger } from "../../src/core/types.js";
import { HostError } from "../../src/forge/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { FakeCodeHost } from "../../test/fakes/fakeCodeHost.js";
import type { ReadsAfter } from "./answerLoser.js";
import { RULES_BRANCH } from "./safety.js";
import type { RunContext } from "./steps.js";

const SILENT: Logger = { event: () => undefined, child: () => SILENT };
const SELF_ID = "9001";

/** A fresh fake repository and what a run on it needs. */
export function fakeRun(): RunContext & { readonly fake: FakeCodeHost } {
  const fake = new FakeCodeHost({ botId: SELF_ID });
  const repo = fake.addRepo("octo-org/widgets-testbed");
  // What a person prepares for the queue.
  fake.setBranch(repo, RULES_BRANCH, "ee".repeat(20));
  fake.enableMergeQueue(repo, RULES_BRANCH);
  // What the adapter makes of a lost answer: it reads, and without a read nobody knows.
  let readsAfter: ReadsAfter | null = null;
  let merges = 0;
  const merge: FakeCodeHost["prs"]["merge"] = async (...args) => {
    const done = await fake.prs.merge(...args);
    merges += 1;
    if (readsAfter === "fail") throw new HostError("transient", "the answer was lost");
    return done;
  };
  const losing = Object.create(fake, { prs: { value: { ...fake.prs, merge } } }) as FakeCodeHost;
  let commits = 0;
  // Commit ids of its own, which the fake never gives out.
  const nextCommit = (): string => `ff${String((commits += 1)).padStart(38, "0")}`;
  return {
    ...{ fake, repo, selfId: SELF_ID, run: "fake" },
    pause: () => Promise.resolve(),
    hostCommits: new Map(),
    notes: [],
    host: guardWrites(losing, () => "live", { log: SILENT }),
    bench: {
      answers: {
        start: (after) => {
          readsAfter = after;
          merges = 0;
        },
        end: () => {
          readsAfter = null;
          return merges;
        },
      },
      makeBranch: (name, from) => {
        const sha = nextCommit();
        fake.setBranch(repo, name, sha, from === null ? [] : [from]);
        return Promise.resolve(sha);
      },
      addCommit: async (name) => {
        const sha = nextCommit();
        const tip = await fake.repo.branchHead(repo, name);
        fake.setBranch(repo, name, sha, tip === null ? [] : [tip]);
        return sha;
      },
      makeConflict: (pr) => {
        const sha = fake.pushHead(pr, nextCommit());
        fake.setMergeability(pr, { conflicts: "conflicting" });
        return Promise.resolve(sha);
      },
      // The fake keeps no author of a commit.
      authorOf: () => Promise.resolve(null),
      // The fake queue does not ask for a check.
      passCheck: () => Promise.resolve(),
      openThread: (pr) => {
        fake.addThread(pr);
        return Promise.resolve();
      },
    },
  };
}
