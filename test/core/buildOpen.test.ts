import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildBranchName, buildMarker, decidePullStart } from "../../src/core/buildOpen.js";
import type { HostFact, HostOpening, SeenPull } from "../../src/core/buildOpen.js";

const yes = <T>(value: T): HostFact<T> => ({ known: true, value });
const unread = (): HostFact<never> => ({ known: false });
const row = { pullNumber: null as number | null };

function host(patch: {
  readonly branch?: HostFact<boolean>;
  readonly pull?: HostFact<SeenPull | null>;
}): HostOpening {
  return { branch: patch.branch ?? unread(), pull: patch.pull ?? unread() };
}

function seen(patch: Partial<SeenPull> & Pick<SeenPull, "number">): SeenPull {
  return {
    number: patch.number,
    marker: patch.marker ?? unread(),
    open: patch.open ?? unread(),
  };
}

describe("opening a pull request for an issue", () => {
  it("names the branch and the marker from the issue number alone", () => {
    assert.equal(buildBranchName(7), "hail/issue-7");
    assert.equal(buildMarker(7), "<!-- hail-build:7 -->");
    assert.throws(() => buildBranchName(0), TypeError);
  });

  it("waits on anything unread, creates only when the host shows no pull request, and stops on a foreign one", () => {
    const cases: readonly {
      readonly name: string;
      readonly host: HostOpening;
      readonly pullNumber?: number;
      readonly action: string;
      readonly reason?: string;
      readonly number?: number;
    }[] = [
      { name: "pull unread", host: host({}), action: "wait" },
      {
        name: "marker unread",
        host: host({ pull: yes(seen({ number: 4, open: yes(true) })) }),
        action: "wait",
      },
      {
        name: "open unread",
        host: host({ pull: yes(seen({ number: 4, marker: yes(true) })) }),
        action: "wait",
      },
      {
        name: "foreign pull",
        host: host({ pull: yes(seen({ number: 4, marker: yes(false), open: yes(true) })) }),
        action: "stop",
        reason: "foreign-pull",
      },
      {
        name: "closed marker",
        host: host({ pull: yes(seen({ number: 4, marker: yes(true), open: yes(false) })) }),
        action: "stop",
        reason: "pull-closed",
      },
      {
        name: "adopt",
        host: host({ pull: yes(seen({ number: 4, marker: yes(true), open: yes(true) })) }),
        action: "adopt",
        number: 4,
      },
      {
        name: "number differs",
        host: host({ pull: yes(seen({ number: 4, marker: yes(true), open: yes(true) })) }),
        pullNumber: 9,
        action: "stop",
        reason: "pull-number-differs",
      },
      {
        name: "recorded missing",
        host: host({ pull: yes(null), branch: yes(false) }),
        pullNumber: 9,
        action: "stop",
        reason: "recorded-pull-missing",
      },
      { name: "branch unread", host: host({ pull: yes(null) }), action: "wait" },
      {
        name: "create without branch",
        host: host({ pull: yes(null), branch: yes(false) }),
        action: "create",
      },
      {
        name: "create on existing branch",
        host: host({ pull: yes(null), branch: yes(true) }),
        action: "create",
      },
    ];
    for (const item of cases) {
      const decision = decidePullStart(
        { pullNumber: item.pullNumber ?? row.pullNumber },
        item.host,
      );
      assert.equal(decision.action, item.action, item.name);
      if (decision.action === "stop") assert.equal(decision.reason, item.reason, item.name);
      if (decision.action === "adopt") assert.equal(decision.number, item.number, item.name);
    }
  });
});
