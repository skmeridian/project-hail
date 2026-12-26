import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { setup } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";

const pull: PullRequest = {
  ...new FakeCodeHost().addPr({ slug: repo.slug }),
  ref: { repo, number: 7 },
  baseBranch: "release/1",
};
const ask = (json: unknown) => {
  const { transport, host } = setup();
  const compared = `${R}/compare/release/1...${pull.headSha}`;
  transport.on("GET", `${compared}?per_page=1&page=2`, { json });
  return host.prs.behindBase(pull);
};

describe("whether the base branch has commits the head lacks", () => {
  it("is the count of the comparison of the base branch with exactly this head", async () => {
    assert.equal(await ask({ status: "ahead", ahead_by: 2, behind_by: 0 }), false);
    assert.equal(await ask({ status: "diverged", ahead_by: 2, behind_by: 1 }), true);
  });

  it("is an error, never no, when GitHub does not name the count", async () => {
    await assert.rejects(ask({ status: "ahead" }));
  });
});
