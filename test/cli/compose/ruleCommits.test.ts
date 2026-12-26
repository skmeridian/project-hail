import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ruleCommits } from "../../../src/cli/compose/ruleCommits.js";
import type { PullCommit } from "../../../src/forge/types.js";

const commit = (sha: string, ...parents: string[]): PullCommit => ({
  ...{ sha, parents, accountIds: [], emails: [] },
  message: `Change ${sha}`,
});
/** The commits marked as Hail's own, when `pushed` maps each pushed head to the commit it began at. */
async function own(commits: PullCommit[], pushed: Record<string, string>): Promise<string[]> {
  const marked = await ruleCommits(commits, (head) => Promise.resolve(pushed[head] ?? null));
  assert.deepEqual(
    marked.map(({ parents }) => parents),
    commits.map(({ parents }) => parents.length),
  );
  return marked.flatMap((one) => (one.own === true ? [one.sha] : []));
}

describe("ruleCommits", () => {
  const branch = [commit("a", "base"), commit("b", "a"), commit("c", "b"), commit("d", "c")];

  it("marks what a push of Hail brought, and nothing of the people around it", async () => {
    assert.deepEqual(await own(branch, {}), []);
    assert.deepEqual(await own(branch, { c: "a" }), ["b", "c"]);
    assert.deepEqual(await own(branch, { b: "a", d: "c" }), ["b", "d"]);
  });

  it("marks the pushed head alone when its start is not under it", async () => {
    assert.deepEqual(await own(branch, { c: "elsewhere" }), ["c"]);
    assert.deepEqual(await own([commit("a", "b"), commit("b", "a")], { b: "x" }), ["b"]);
  });

  it("does not take the other side of a merge for its own", async () => {
    const merged = [commit("a", "base"), commit("p", "base"), commit("m", "a", "p")];
    assert.deepEqual(await own(merged, { m: "a" }), ["m"]);
  });

  it("marks nothing when the record cannot be read", async () => {
    const gone = () => Promise.reject(new Error("no answer"));
    await assert.rejects(ruleCommits(branch, gone), /no answer/u);
  });
});
