import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { threadKeyOf } from "../../src/cli/commands/status.js";

import {
  issueJsonOf,
  issuesListText,
  issueTextOf,
  issueTextsOf,
} from "../../src/cli/commands/statusIssues.js";
import { safeJson } from "../../src/cli/untrustedText.js";
import { issueStatusOf } from "../../src/core/issueStatus.js";
import type { IssueFacts } from "../../src/core/issueStatus.js";

const NOW = new Date("2026-12-29T12:00:00.000Z");
const entry = (over: Partial<IssueFacts>) => {
  const facts: IssueFacts = {
    ...{
      forge: "main",
      repoId: "4711",
      repo: "octo-org/widgets",
      issue: 12,
      state: "question",
      reason: "build-plan-approval",
    },
    ...{ optedAt: null, updatedAt: new Date("2026-12-29T10:00:00Z"), nextTryAt: null },
    ...{ questionAt: new Date("2026-12-29T11:30:00Z"), planNumber: 2, pullNumber: null },
    ...{ parentIssue: null, part: null, parts: [], waitsFor: null, attempts: 1, round: 1 },
    ...{ held: false, job: null, agent: null },
    hasBuildResult: false,
    ...over,
  };
  return { facts, status: issueStatusOf(facts, NOW) };
};

describe("issues in the answer of hail status", () => {
  it("puts who, why and what to write into the first two lines", () => {
    const [first, second] = issueTextOf(entry({}), NOW).split("\n");
    assert.equal(
      first,
      "Issue octo-org/widgets#12: a maintainer must act. Planning is waiting for approval of this plan.",
    );
    assert.match(second ?? "", /\(30 min\)\. To move it, write bot:approve 2 on the issue\./u);
  });

  it("names the parts, the parent and the pull request", () => {
    const parts = [
      { number: 1, issue: 21, done: true },
      { number: 2, issue: null, done: false },
    ];
    const split = issueTextOf(entry({ state: "split", reason: "build-split", parts }), NOW);
    assert.match(split, /Parts: 1 #21 done, 2 not created yet/u);
    const part = issueTextOf(
      entry({ state: "open", reason: "build-open", parentIssue: 9, part: 2, pullNumber: 31 }),
      NOW,
    );
    assert.match(part, /Pull request: #31\nPart 2 of issue #9/u);
  });

  it("counts what it does not show, and says nothing when there is no issue", () => {
    const counts = new Map([["needs-approval", 3]]);
    const list = issuesListText([entry({}), entry({ issue: 13 })], 3, counts, NOW, 1);
    assert.match(list, /^\n3 issue\(s\) to build: 3 needs-approval\.\n/u);
    assert.match(list, /\n2 more not shown/u);
    assert.equal(issuesListText([], 0, new Map(), NOW, 50), "");
  });

  it("names the code host only when the issues are on several", () => {
    const pair = [entry({}), entry({ forge: "other" })];
    assert.match(issueTextsOf(pair, NOW).join(""), /#12@main: [^]*#12@other: /u);
    assert.match(issuesListText(pair, 2, new Map(), NOW, 50), /#12@main {2}[^]*#12@other {2}/u);
    assert.doesNotMatch(issueTextsOf(pair.slice(1), NOW).join(""), /@other/u);
    assert.equal(pair.map(issueJsonOf)[1]?.["forge"], "other");
  });

  it("lets no stored text steer a terminal or fill it", () => {
    const hostile = entry({ repo: `octo\u001b[2J${"x".repeat(9_000)}`, reason: "do\u001b this" });
    const text = issueTextOf(hostile, NOW) + issuesListText([hostile], 1, new Map(), NOW, 50);
    for (const out of [text, safeJson(issueJsonOf(hostile))]) {
      assert.ok(!out.includes("\u001b"));
      assert.ok(!out.includes("do this"));
      assert.ok(out.length < 3_000);
    }
  });
});

describe("the name of a pull request or an issue", () => {
  it("takes the code host behind the number, as Hail writes it", () => {
    assert.equal(threadKeyOf("octo-org/widgets#12@other", undefined), "octo-org/widgets#12@other");
    assert.equal(threadKeyOf("#12", "octo-org/widgets"), "octo-org/widgets#12");
    assert.equal(threadKeyOf("octo-org/widgets@other#12", undefined), undefined);
    assert.equal(threadKeyOf("octo-org/widgets#3000000000", undefined), undefined);
  });

  it("tells the place in the line and what a person gave", () => {
    const given = (over: Parameters<typeof entry>[0]) => {
      const one = entry(over);
      const { place, order } = issueJsonOf(one);
      return [place, order, issueTextOf(one, NOW).split("\n")[2]];
    };
    const next = { kind: "next", position: null } as const;
    assert.deepEqual(given({ place: 3, order: next }), [
      ...[3, next],
      "Place in line: 3. A person put it next.",
    ]);
    const second = { kind: "position", position: 2 } as const;
    assert.equal(given({ order: second })[2], "A person put it at position 2.");
    const later = { kind: "not-now", position: null } as const;
    assert.equal(given({ order: later })[2], "A person said not now.");
    assert.deepEqual(given({}).slice(0, 2), [null, null]);
    assert.match(
      issuesListText([entry({ place: 3 })], 1, new Map(), NOW, 5),
      /\. Place in line: 3\./u,
    );
  });
});
