/** The same run on the fake code host the tests use, behind the same write guard. */
import type { Logger } from "../../src/core/types.js";
import { HostError } from "../../src/forge/types.js";
import type { PrRef, Sha } from "../../src/forge/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { FakeCodeHost } from "../../test/fakes/fakeCodeHost.js";
import type { ReadsAfter } from "./answerLoser.js";
import { RULES_BRANCH, RULES_CHECK } from "./safety.js";
import type { RunContext } from "./steps.js";

const SILENT: Logger = { event: () => undefined, child: () => SILENT };
const SELF_ID = "9001";

/** One branch GitHub makes for a queued pull request, and the commit it tests. */
interface QueueBranch {
  readonly name: string;
  readonly sha: Sha;
}

/**
 * A fresh fake repository and what a run on it needs.
 *
 * The queue does what GitHub does and nothing more: enqueue makes the
 * `gh-readonly-queue` branch at a commit of its own, and a later read of the
 * pull request merges it once the check on that commit has passed. Reporting
 * the check does not merge by itself.
 */
export function fakeRun(): RunContext & { readonly fake: FakeCodeHost } {
  const fake = new FakeCodeHost({ botId: SELF_ID });
  const repo = fake.addRepo("octo-org/widgets-testbed");
  // What a person prepares for the queue.
  fake.setBranch(repo, RULES_BRANCH, "ee".repeat(20));
  fake.enableMergeQueue(repo, RULES_BRANCH);
  fake.setRequiredChecks(repo, RULES_BRANCH, {
    checks: [{ name: RULES_CHECK }],
    unread: null,
  });
  // What the adapter makes of a lost answer: it reads, and without a read nobody knows.
  let readsAfter: ReadsAfter | null = null;
  let merges = 0;
  const merge: FakeCodeHost["prs"]["merge"] = async (...args) => {
    const done = await fake.prs.merge(...args);
    merges += 1;
    if (readsAfter === "fail") throw new HostError("transient", "the answer was lost");
    return done;
  };
  let commits = 0;
  // Commit ids of its own, which the fake never gives out.
  const nextCommit = (): string => `ff${String((commits += 1)).padStart(38, "0")}`;
  const queued = new Map<number, QueueBranch>();
  /** Merges a queued pull request whose queue commit already has a passing check. */
  const mergeIfGreen = async (ref: PrRef): Promise<void> => {
    const pending = queued.get(ref.number);
    if (pending === undefined) return;
    const passed = (await fake.checks.atCommit(repo, pending.sha)).some(
      (run) => run.name === RULES_CHECK && run.conclusion === "success",
    );
    if (!passed) return;
    const view = await fake.prs.get(ref);
    if (view.state !== "open") return;
    await fake.prs.merge(ref, { method: "merge", expectedHead: view.headSha });
    fake.setBranch(repo, view.baseBranch, pending.sha, [view.headSha]);
    fake.setQueueRemoval(ref, {
      at: "2020-01-01T00:00:00.000Z",
      reason: "merged",
      batchSha: pending.sha,
    });
    fake.setBranch(repo, pending.name, null);
    queued.delete(ref.number);
  };
  const get: FakeCodeHost["prs"]["get"] = async (ref) => {
    await mergeIfGreen(ref);
    return fake.prs.get(ref);
  };
  const realQueue = fake.mergeQueue;
  if (realQueue === undefined) throw new Error("the fake has no merge queue");
  const queue = {
    ...realQueue,
    enqueue: async (ref: PrRef, expectedHead: Sha): Promise<void> => {
      await realQueue.enqueue(ref, expectedHead);
      const view = fake.peekPr(ref);
      const sha = nextCommit();
      const name = `gh-readonly-queue/${view.baseBranch}/pr-${String(ref.number)}-${expectedHead}`;
      fake.setBranch(repo, name, sha, [expectedHead]);
      queued.set(ref.number, { name, sha });
    },
    dequeue: async (ref: PrRef): Promise<void> => {
      await realQueue.dequeue(ref);
      const pending = queued.get(ref.number);
      if (pending !== undefined) fake.setBranch(repo, pending.name, null);
      queued.delete(ref.number);
    },
  };
  const losing = Object.create(fake, {
    prs: { value: { ...fake.prs, merge, get } },
    mergeQueue: { value: queue },
  }) as FakeCodeHost;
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
      passCheck: (sha) => {
        fake.setCheck(repo, sha, {
          name: RULES_CHECK,
          status: "completed",
          conclusion: "success",
          headSha: sha,
        });
        return Promise.resolve();
      },
      prepareFile: (name, from) => {
        const sha = nextCommit();
        fake.setBranch(repo, name, sha, [from]);
        return Promise.resolve(sha);
      },
      branches: () => Promise.resolve(fake.branches(repo)),
      openThread: (pr) => {
        fake.addThread(pr);
        return Promise.resolve();
      },
    },
  };
}
