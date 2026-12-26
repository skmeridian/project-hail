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
  return {
    ...{ fake, repo, selfId: SELF_ID, run: "fake" },
    host: guardWrites(fake, () => "live", { log: SILENT }),
    bench: {
      makeBranch: (name, from) => {
        // Commit ids of its own, which the fake never gives out.
        const sha = `ff${String((commits += 1)).padStart(38, "0")}`;
        fake.setBranch(repo, name, sha, from === null ? [] : [from]);
        return Promise.resolve(sha);
      },
      openThread: (pr) => {
        fake.addThread(pr);
        return Promise.resolve();
      },
    },
  };
}
