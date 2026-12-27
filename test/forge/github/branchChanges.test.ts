import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, isHostError } from "../../../src/forge/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { setup } from "./hostSetup.js";
import { API } from "./stubTransport.js";
import { R, repo } from "./restFixtures.js";

const fake = new FakeCodeHost().addPr({ slug: repo.slug });
const pull: PullRequest = { ...fake, ref: { repo, number: 7 }, headBranch: "topic/one" };
const ZERO = "0".repeat(40);
const WHEN = "2026-01-01T00:00:00Z";
const alice = { login: "alice", id: 1001, type: "User" };

function entry(over: Record<string, unknown> = {}): unknown {
  return {
    before: "b".repeat(40),
    after: pull.headSha,
    timestamp: WHEN,
    activity_type: "push",
    actor: alice,
    ...over,
  };
}

describe("who changed a branch on GitHub", () => {
  it("follows the Link header's after cursor and stops at the newest creation", async () => {
    const { transport, host } = setup();
    const next = `${API}${R}/activity?after=cursor-1&per_page=100`;
    transport.on("GET", /\/activity/u, (_request, call) =>
      call === 1
        ? {
            json: [entry({ activity_type: "push" })],
            headers: { link: `<${next}>; rel="next"` },
          }
        : {
            json: [
              entry({
                activity_type: "branch_creation",
                before: ZERO,
                after: "c".repeat(40),
                actor: alice,
              }),
            ],
            headers: { link: `<${API}${R}/activity?after=cursor-2&per_page=100>; rel="next"` },
          },
    );
    const history = await host.prs.branchChanges(pull);
    assert.equal(history.cutOff, false);
    assert.deepEqual(
      history.changes.map((change) => change.kind),
      ["pushed", "created"],
    );
    assert.equal(history.changes[1]?.before, ZERO);
    assert.deepEqual(transport.calls, [
      `GET ${R}/activity?ref=refs%2Fheads%2Ftopic%2Fone&per_page=100`,
      `GET ${R}/activity?after=cursor-1&per_page=100`,
    ]);
    assert.equal(
      transport.calls.some((call) => call.includes("page=2")),
      false,
    );
  });

  it("maps an unknown kind to other, a merge to merge, and a null actor to nobody", async () => {
    const { transport, host } = setup();
    transport.on("GET", /\/activity/u, {
      json: [
        entry({ activity_type: "deployment" }),
        entry({ activity_type: "pr_merge", actor: { login: "alice", id: 1001, type: "User" } }),
        entry({ activity_type: "merge_queue_merge" }),
        entry({ actor: null }),
      ],
    });
    const history = await host.prs.branchChanges(pull);
    assert.deepEqual(
      history.changes.map((change) => change.kind),
      ["other", "merge", "merge", "pushed"],
    );
    assert.equal(history.changes[3]?.actorId, undefined);
    assert.equal(history.changes[0]?.actorId, "1001");
    assert.equal(transport.calls.length, 1);
  });

  it("reports a list cut off after 10 pages and does not fetch another", async () => {
    const { transport, host } = setup();
    transport.on("GET", /\/activity/u, (_request, call) => ({
      json: [entry({ after: "d".repeat(40), before: "e".repeat(40) })],
      headers: {
        link: `<${API}${R}/activity?after=cursor-${String(call)}&per_page=100>; rel="next"`,
      },
    }));
    const history = await host.prs.branchChanges(pull);
    assert.equal(history.cutOff, true);
    assert.equal(history.changes.length, 10);
    assert.equal(transport.calls.length, 10);
  });

  it("is forbidden when the read is answered 403", async () => {
    const { transport, host } = setup();
    transport.on("GET", /\/activity/u, new HostError("forbidden", "no", 403));
    await assert.rejects(
      host.prs.branchChanges(pull),
      (err: unknown) => isHostError(err, "forbidden") && err.status === 403,
    );
  });
});
