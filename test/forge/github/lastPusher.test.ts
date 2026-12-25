import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { setup } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";

const fake = new FakeCodeHost().addPr({ slug: repo.slug });
const pull: PullRequest = { ...fake, ref: { repo, number: 7 }, headBranch: "topic/one" };
const PATH = `${R}/activity?ref=refs%2Fheads%2Ftopic%2Fone&per_page=100`;
const alice = { login: "alice", id: 1001, type: "User" };
const entry = (over: Record<string, unknown> = {}): unknown => ({
  ...{ after: pull.headSha, activity_type: "push", actor: alice },
  ...over,
});
function ask(json: readonly unknown[], over: Partial<PullRequest> = {}) {
  const { transport, host } = setup();
  transport.on("GET", PATH, { json });
  return { transport, answer: host.prs.lastPusher({ ...pull, ...over }) };
}

describe("who pushed the head of a pull request on GitHub", () => {
  it("is the account of the newest push that made the branch point at the head", async () => {
    const older = entry({ actor: { login: "bob", id: 1002, type: "User" } });
    const elsewhere = entry({
      after: "e".repeat(40),
      actor: { login: "carol", id: 3, type: "User" },
    });
    for (const activity_type of ["push", "force_push", "branch_creation"]) {
      const { answer } = ask([elsewhere, entry({ activity_type }), older]);
      assert.deepEqual(await answer, { login: "alice", id: "1001", isBot: false });
    }
  });

  it("is nobody when no push of this head is listed or its account is gone", async () => {
    for (const entries of [
      [],
      [entry({ after: "e".repeat(40) })],
      [entry({ activity_type: "pr_merge" })],
      [entry({ actor: null })],
      [entry({ actor: { login: "alice", type: "User" } })],
    ]) {
      assert.equal(await ask(entries).answer, null);
    }
  });

  it("is not asked for a head in a fork", async () => {
    const { transport, answer } = ask([entry()], { headIsFork: true });
    assert.equal(await answer, null);
    assert.deepEqual(transport.calls, []);
  });
});
