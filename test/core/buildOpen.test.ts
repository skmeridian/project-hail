import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildBranchName,
  buildMarker,
  availableBuildRound,
  decidePullStart,
  firstBuildRound,
} from "../../src/core/buildOpen.js";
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
const pulls = (...items: SeenPull[]): HostFact<readonly SeenPull[]> => yes(items);

describe("opening an issue pull request", () => {
  it("makes round-specific branch names and markers", () => {
    assert.equal(buildBranchName(7), "hail/issue-7");
    assert.equal(buildMarker(7), "<!-- hail-build:7 -->");
    assert.equal(buildBranchName(7, 2), "hail/issue-7-round-2");
    assert.equal(buildMarker(7, 2), "<!-- hail-build:7:round-2 -->");
    assert.throws(() => buildBranchName(0), TypeError);
  });

  it("picks the first free round, waits on unread names, and checks no more than 20", async () => {
    const chosen = await availableBuildRound(7, 4, (name) =>
      Promise.resolve(name.endsWith("round-6") ? "free" : "taken"),
    );
    assert.deepEqual(chosen, { known: true, round: 6 });
    const unsure = await availableBuildRound(7, 4, () => Promise.resolve("unread"));
    assert.deepEqual(unsure, { known: false, kind: "unread" });
    let asked = 0;
    const used = await availableBuildRound(7, 1, () => {
      asked += 1;
      return Promise.resolve("taken");
    });
    assert.deepEqual([used, asked], [{ known: false, kind: "used" }, 20]);
  });

  it("examines own candidates after foreign marked pulls and waits on unread identity", () => {
    assert.deepEqual(decidePullStart({ pullNumber: null, resultCommit: null }, host({})), {
      action: "wait",
    });
    for (const facts of [
      { authorOwn: yes(false), headInRepo: yes(true) },
      { authorOwn: yes(true), headInRepo: yes(false) },
    ]) {
      assert.deepEqual(
        decidePullStart(
          { pullNumber: null, resultCommit: "abc" },
          host({
            branch: yes(null),
            pull: pulls(seen({ number: 4, marker: yes(true), state: yes("open"), ...facts })),
          }),
        ),
        { action: "push" },
      );
    }
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({
          branch: yes(null),
          pull: pulls(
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
          branch: yes(null),
          pull: pulls(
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
      { action: "stop", reason: "result-missing" },
    );
  });

  it("pushes a missing branch and compares an existing head to the saved result", () => {
    assert.deepEqual(
      decidePullStart({ pullNumber: null, resultCommit: null }, host({ pull: yes([]) })),
      {
        action: "stop",
        reason: "result-missing",
      },
    );
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({ pull: yes([]), branch: yes(null) }),
      ),
      { action: "stop", reason: "result-missing" },
    );
    const memory = { pullNumber: null, resultCommit: "abc" };
    assert.deepEqual(
      decidePullStart(memory, host({ pull: yes([]), branch: yes({ head: "abc" }) })),
      { action: "create" },
    );
    assert.deepEqual(
      decidePullStart(memory, host({ pull: yes([]), branch: yes({ head: "def" }) })),
      { action: "stop", reason: "branch-head-differs" },
    );
    assert.deepEqual(decidePullStart(memory, host({ pull: yes([]) })), { action: "wait" });
  });

  it("never opens a second pull request when a recorded one is missing from the list", () => {
    const memory = { pullNumber: 7, resultCommit: "abc" };
    assert.deepEqual(decidePullStart(memory, host({ pull: yes([]), branch: yes(null) })), {
      action: "wait",
    });
    const other: SeenPull = {
      number: 9,
      marker: yes(true),
      authorOwn: yes(true),
      headInRepo: yes(true),
      state: yes("open"),
    };
    assert.deepEqual(decidePullStart(memory, host({ pull: yes([other]), branch: yes(null) })), {
      action: "stop",
      reason: "pull-number-differs",
    });
  });

  it("reports merged separately from closed and ignores a pull with a missing marker", () => {
    const own = { marker: yes(true), authorOwn: yes(true), headInRepo: yes(true) };
    const memory = { pullNumber: null, resultCommit: null };
    assert.deepEqual(
      decidePullStart(
        memory,
        host({ pull: pulls(seen({ number: 4, ...own, state: yes("merged") })) }),
      ),
      { action: "merged", number: 4 },
    );
    assert.deepEqual(
      decidePullStart(
        memory,
        host({ pull: pulls(seen({ number: 4, ...own, state: yes("closed") })) }),
      ),
      { action: "stop", reason: "pull-closed" },
    );
    assert.deepEqual(
      decidePullStart(
        memory,
        host({
          branch: yes(null),
          pull: pulls(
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
      { action: "stop", reason: "result-missing" },
    );
  });

  it("requires a saved result before pushing and recorded own pulls survive marker edits", () => {
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({ pull: yes([]), branch: yes(null) }),
      ),
      { action: "stop", reason: "result-missing" },
    );
    assert.deepEqual(
      decidePullStart(
        { pullNumber: 7, resultCommit: null },
        host({
          pull: pulls(
            seen({
              number: 7,
              marker: yes(false),
              authorOwn: yes(true),
              headInRepo: yes(true),
              state: yes("open"),
            }),
          ),
        }),
      ),
      { action: "adopt", number: 7 },
    );
  });

  it("prefers the recorded pull, otherwise open then merged then closed and lowest number", () => {
    const item = (number: number, state: "open" | "closed" | "merged") =>
      seen({
        number,
        marker: yes(true),
        authorOwn: yes(true),
        headInRepo: yes(true),
        state: yes(state),
      });
    assert.deepEqual(
      decidePullStart(
        { pullNumber: 9, resultCommit: null },
        host({ pull: pulls(item(4, "open"), item(9, "closed")) }),
      ),
      { action: "stop", reason: "pull-closed" },
    );
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({ pull: pulls(item(9, "merged"), item(7, "open"), item(3, "open")) }),
      ),
      { action: "adopt", number: 3 },
    );
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({ pull: pulls(item(9, "closed"), item(7, "merged")) }),
      ),
      { action: "merged", number: 7 },
    );
    assert.deepEqual(
      decidePullStart(
        { pullNumber: null, resultCommit: null },
        host({
          pull: pulls(
            item(9, "merged"),
            seen({ number: 3, marker: yes(true), authorOwn: yes(true), headInRepo: yes(true) }),
          ),
        }),
      ),
      { action: "wait" },
    );
  });

  it("chooses first round from all host branch and own pull markers", () => {
    assert.deepEqual(firstBuildRound({ known: true, value: { branches: [], pulls: [] } }, 7), {
      known: true,
      round: 1,
    });
    assert.deepEqual(
      firstBuildRound(
        {
          known: true,
          value: {
            branches: ["hail/issue-7-round-2"],
            pulls: [{ authorOwn: yes(true), marker: yes("<!-- hail-build:7:round-4 -->") }],
          },
        },
        7,
      ),
      { known: true, round: 5 },
    );
    assert.throws(() => firstBuildRound({ known: false }, 0), TypeError);
    assert.deepEqual(
      firstBuildRound(
        yes({
          branches: ["hail/issue-7-round-2", "hail/issue-7-round-99999999999999999999"],
          pulls: [],
        }),
        7,
      ),
      { known: false },
    );
    assert.deepEqual(firstBuildRound({ known: false }, 7), { known: false });
    assert.deepEqual(
      firstBuildRound(yes({ branches: ["hail/issue-7-round-2147483647"], pulls: [] }), 7),
      { known: false },
    );
    assert.deepEqual(
      firstBuildRound(yes({ branches: ["hail/issue-7-round-2147483648"], pulls: [] }), 7),
      { known: false },
    );
    assert.deepEqual(
      firstBuildRound(
        {
          known: true,
          value: { branches: [], pulls: [{ authorOwn: unread(), marker: yes(null) }] },
        },
        7,
      ),
      { known: true, round: 1 },
    );
    assert.deepEqual(
      firstBuildRound(
        {
          known: true,
          value: { branches: [], pulls: [{ authorOwn: unread(), marker: unread() }] },
        },
        7,
      ),
      { known: false },
    );
  });
});
