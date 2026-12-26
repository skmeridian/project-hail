import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { isHostError } from "../../../src/forge/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { setup } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";

const pull: PullRequest = {
  ...new FakeCodeHost().addPr({ slug: repo.slug }),
  ref: { repo, number: 7 },
};
const sha = (digit: string): string => digit.repeat(40);
const entry = (id: string, verified: unknown): unknown => ({
  sha: id,
  commit: { verification: { verified, reason: verified === true ? "valid" : "unsigned" } },
});
const ask = (json: readonly unknown[]) => {
  const { transport, host } = setup();
  transport.on("GET", `${R}/pulls/7/commits?per_page=100`, { json });
  return host.prs.unsignedCommits(pull);
};

describe("the commits of a pull request that GitHub does not call verified", () => {
  it("are none when every commit up to the head is verified, and are named otherwise", async () => {
    const head = entry(pull.headSha, true);
    assert.deepEqual(await ask([entry(sha("1"), true), head]), []);
    assert.deepEqual(await ask([entry(sha("1"), false), head]), [sha("1")]);
    assert.deepEqual(await ask([head, entry(sha("1"), true), entry(pull.headSha, false)]), [
      pull.headSha,
    ]);
  });

  it("are an error, never none, when the list is empty, ends elsewhere or may be cut off", async () => {
    const head = entry(pull.headSha, true);
    for (const list of [[], [head, entry(sha("1"), true)]]) {
      await assert.rejects(ask(list), (error) => isHostError(error, "transient"));
    }
    const many = Array.from({ length: 249 }, () => entry(sha("1"), true));
    assert.deepEqual(await ask([...many, head].slice(1)), []);
    await assert.rejects(ask([...many, head]), (error) => isHostError(error, "truncated"));
    for (const verified of [undefined, null, "true"]) {
      await assert.rejects(ask([entry(pull.headSha, verified)]));
    }
  });
});

describe("the commits of a pull request, for the rules about them", () => {
  const read = (json: readonly unknown[]) => {
    const { transport, host } = setup();
    transport.on("GET", `${R}/pulls/7/commits?per_page=100`, { json });
    return host.prs.commits(pull);
  };
  const commit = (id: string, message: unknown, ...parents: string[]) => ({
    ...{ sha: id, commit: { message } },
    parents: parents.map((parent) => ({ sha: parent })),
    ...{ author: { id: 7 }, committer: id === sha("1") ? null : { id: 9 } },
  });

  it("are named with their message, parents and accounts, oldest first", async () => {
    const merge = commit(pull.headSha, "Merge\r\n\r\nmain", sha("1"), sha("2"));
    assert.deepEqual(await read([commit(sha("1"), "Add a widget", sha("0")), merge]), [
      {
        sha: sha("1"),
        message: "Add a widget",
        parents: [sha("0")],
        accountIds: ["7"],
        emails: [],
      },
      {
        sha: pull.headSha,
        message: "Merge\r\n\r\nmain",
        parents: [sha("1"), sha("2")],
        accountIds: ["7", "9"],
        emails: [],
      },
    ]);
  });

  it("come with the addresses they state for author and committer, as far as there are any", async () => {
    const stated = async (author: unknown, committer: unknown) => {
      const entry = {
        sha: pull.headSha,
        commit: { message: "Add", author, committer },
        parents: [],
      };
      return (await read([entry]))?.[0]?.emails;
    };
    const [one, two] = ["alice", "bob"].map((name) => [name, "users.example"].join("@"));
    assert.deepEqual(await stated({ email: one }, { email: two }), [one, two]);
    assert.deepEqual(await stated(null, { email: two }), [two]);
    assert.deepEqual(await stated({ name: "Alice" }, null), []);
    await assert.rejects(stated({ email: 7 }, null));
  });

  it("are an error when the list ends elsewhere or a message is missing", async () => {
    await assert.rejects(read([commit(sha("1"), "Add")]), (error) =>
      isHostError(error, "transient"),
    );
    await assert.rejects(read([commit(pull.headSha, null)]));
  });
});
