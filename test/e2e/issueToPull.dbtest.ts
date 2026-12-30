import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BOB } from "./support/issueHost.js";
import { SLUG, agents, item, open, run, writesOf } from "./support/issueWorld.js";

const PUSH = [
  "GET /octo-org/widgets.git/info/refs?service=git-receive-pack",
  "POST /octo-org/widgets.git/git-receive-pack",
];
/** Everything Hail writes from a label to a merge, in order. */
const WHOLE_WAY = [
  ...PUSH,
  `POST /api/v3/repos/${SLUG}/pulls`,
  `POST /api/v3/repos/${SLUG}/issues/13/labels`,
  // It is open.
  `POST /api/v3/repos/${SLUG}/issues/12/comments`,
  // The review, the fix and what was fixed, and the second review.
  `POST /api/v3/repos/${SLUG}/issues/13/comments`,
  ...PUSH,
  `POST /api/v3/repos/${SLUG}/issues/13/comments`,
  `POST /api/v3/repos/${SLUG}/issues/13/comments`,
  `PUT /api/v3/repos/${SLUG}/pulls/13/merge`,
];

describe("from a labelled issue to a merged pull request", { timeout: 600_000 }, () => {
  it("plans, builds, opens, reviews, fixes and merges, and is then at rest", async () => {
    const world = await open();
    const { host, github } = world;
    try {
      await run(world);
      assert.deepEqual(github.unknown, []);
      assert.deepEqual(await agents(world.record), ["plan", "build", "judge", "fix", "judge"]);
      assert.deepEqual(await item(world), [{ state: "done", pull_number: 13 }]);
      assert.equal(host.issueClosed, true);
      assert.deepEqual(host.pull?.labels, ["bot"]);
      const writes = writesOf(world);
      assert.deepEqual(writes, WHOLE_WAY);
      await run(world);
      assert.deepEqual(writesOf(world), writes);
      assert.equal((await agents(world.record)).length, 5);
    } finally {
      await world.close();
    }
  });

  it("finds its own pull request when the answer about it was lost", async () => {
    const world = await open();
    const { host } = world;
    host.dropNext = "pull";
    try {
      await run(world);
      assert.equal(host.dropNext, null);
      assert.deepEqual(await item(world), [{ state: "done", pull_number: 13 }]);
      const opened = writesOf(world).filter((write) => write.endsWith("/pulls"));
      assert.equal(opened.length, 1);
      assert.deepEqual(await agents(world.record), ["plan", "build", "judge", "fix", "judge"]);
    } finally {
      await world.close();
    }
  });

  for (const { name, options } of [
    { name: "without `build.enabled`", options: { build: false } },
    { name: "in shadow", options: { mode: "shadow" } },
    { name: "when somebody without rights set the label", options: { labeler: BOB } },
  ] as const) {
    it(`starts no agent and writes nothing ${name}`, async () => {
      const world = await open(options);
      try {
        await run(world);
        assert.deepEqual(world.github.unknown, []);
        assert.deepEqual(await agents(world.record), []);
        assert.deepEqual(writesOf(world), []);
      } finally {
        await world.close();
      }
    });
  }
});
