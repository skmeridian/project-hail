import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildBranchName, buildMarker, decidePullStart } from "../../src/core/buildOpen.js";
import type { HostFact, HostOpening, SeenPull } from "../../src/core/buildOpen.js";

const yes = <T>(value: T): HostFact<T> => ({ known: true, value });
const unread = (): HostFact<never> => ({ known: false });
function seen(patch: Partial<SeenPull> & Pick<SeenPull, "number">): SeenPull {
  return {
    number: patch.number,
    marker: patch.marker ?? unread(),
    authorOwn: patch.authorOwn ?? unread(),
    headInRepo: patch.headInRepo ?? unread(),
    state: patch.state ?? unread(),
  };
}
function host(patch: Partial<HostOpening>): HostOpening {
  return { branch: patch.branch ?? unread(), pull: patch.pull ?? unread() };
}

describe("opening an issue pull request", () => {
  it("makes round-specific branch names and markers", () => {
    assert.equal(buildBranchName(7), "hail/issue-7");
    assert.equal(buildMarker(7), "<!-- hail-build:7 -->");
    assert.equal(buildBranchName(7, 2), "hail/issue-7-round-2");
    assert.equal(buildMarker(7, 2), "<!-- hail-build:7:round-2 -->");
    assert.throws(() => buildBranchName(0), TypeError);
  });

  it("ignores a foreign marked pull, waits on unread facts, and adopts its own open pull", () => {
    assert.deepEqual(decidePullStart({ pullNumber: null, resultCommit: null }, host({})), {
      action: "wait",
    });
    for (const facts of [
      { authorOwn: yes(false), headInRepo: yes(true) },
      { authorOwn: yes(true), headInRepo: yes(false) },
    ]) {
      assert.deepEqual(
        decidePullStart(
          { pullNumber: null, resultCommit: null },
          host({ pull: yes(seen({ number: 4, marker: yes(true), state: yes("open"), ...facts })) }),
        ),
        { action: "ignore" },
      );
    }
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({
          pull: yes(
            seen({
              number: 4,
              marker: yes(true),
              authorOwn: yes(true),
              headInRepo: yes(true),
              state: yes("open"),
            }),
          ),
        }),
      ),
      { action: "adopt", number: 4 },
    );
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({
          pull: yes(
            seen({
              number: 5,
              marker: yes(false),
              authorOwn: unread(),
              headInRepo: yes(true),
              state: unread(),
            }),
          ),
        }),
      ),
      { action: "ignore" },
    );
  });

  it("pushes a missing branch and compares an existing head to the saved result", () => {
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({ pull: yes(null), branch: yes(null) }),
      ),
      { action: "push" },
    );
    const memory = { pullNumber: null, resultCommit: "abc" };
    assert.deepEqual(
      decidePullStart(memory, host({ pull: yes(null), branch: yes({ head: "abc" }) })),
      { action: "create" },
    );
    assert.deepEqual(
      decidePullStart(memory, host({ pull: yes(null), branch: yes({ head: "def" }) })),
      { action: "stop", reason: "branch-head-differs" },
    );
    assert.deepEqual(decidePullStart(memory, host({ pull: yes(null) })), { action: "wait" });
  });

  it("reports merged separately from closed and ignores a pull with a missing marker", () => {
    const own = { marker: yes(true), authorOwn: yes(true), headInRepo: yes(true) };
    const memory = { pullNumber: null, resultCommit: null };
    assert.deepEqual(
      decidePullStart(
        memory,
        host({ pull: yes(seen({ number: 4, ...own, state: yes("merged") })) }),
      ),
      { action: "merged", number: 4 },
    );
    assert.deepEqual(
      decidePullStart(
        memory,
        host({ pull: yes(seen({ number: 4, ...own, state: yes("closed") })) }),
      ),
      { action: "stop", reason: "pull-closed" },
    );
    assert.deepEqual(
      decidePullStart(
        memory,
        host({
          pull: yes(
            seen({
              number: 4,
              marker: yes(false),
              authorOwn: yes(true),
              headInRepo: yes(true),
              state: yes("open"),
            }),
          ),
        }),
      ),
      { action: "ignore" },
    );
  });
});
