/** The same run on the fake code host the tests use, behind the same write guard. */
import type { Logger } from "../../src/core/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { FakeCodeHost } from "../../test/fakes/fakeCodeHost.js";
import type { RunContext } from "./steps.js";

const SILENT: Logger = { event: () => undefined, child: () => SILENT };
const SELF_ID = "9001";

/** A fresh fake repository and what a run on it needs. */
export function fakeRun(): RunContext & { readonly fake: FakeCodeHost } {
  const fake = new FakeCodeHost({ botId: SELF_ID });
  const repo = fake.addRepo("octo-org/widgets-testbed");
  let commits = 0;
  // Commit ids of its own, which the fake never gives out.
  const nextCommit = (): string => `ff${String((commits += 1)).padStart(38, "0")}`;
  return {
    ...{ fake, repo, selfId: SELF_ID, run: "fake" },
    pause: () => Promise.resolve(),
    hostCommits: new Map(),
    host: guardWrites(fake, () => "live", { log: SILENT }),
    bench: {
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
      openThread: (pr) => {
        fake.addThread(pr);
        return Promise.resolve();
      },
    },
  };
}
