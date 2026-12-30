import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { ISSUE_STATUS_STATES } from "../../src/core/issueStatus.js";
import { STATUS_STATES } from "../../src/core/status.js";
import type { SnapshotEntry, StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { statusPage } from "../../src/web/statusPage.js";
import { STATUS_PAGE_CSP } from "../../src/web/statusPageStyle.js";

const AT = new Date("2031-03-04T12:00:00Z");
const after = (minutes: number): Date => new Date(AT.getTime() + minutes * 60_000);

const ENTRY: SnapshotEntry = {
  ...{ kind: "pull-request", repository: "octo-org/widgets", number: 9, state: "needs-you" },
  place: null,
  order: null,
  ...{ who: "maintainer", cause: "A fixed sentence.", code: null, assumed: false },
  ...{
    since: after(-1500),
    next: null,
    doingSince: null,
    reviews: [],
    command: "comment: bot:retry",
  },
  ...{
    shadow: false,
    pullRequest: null,
    parent: null,
    part: null,
    parts: [],
    runs: [],
    usage: { runs: 0, tokens: 0, costUsd: null, unpriced: 0 },
    waitsFor: null,
  },
};
const ISSUE: SnapshotEntry = { ...ENTRY, kind: "issue", number: 12, state: "split", command: null };

function snapshot(entries: readonly SnapshotEntry[], more = 0): StatusSnapshot {
  const of = (kind: SnapshotEntry["kind"], hidden: number) => {
    const own = entries.filter((entry) => entry.kind === kind);
    return { total: own.length + hidden, shown: own.length, counts: {}, entries: own };
  };
  return {
    ...{ schema: 1, readAt: AT, everySeconds: 120, worker: { state: "running", lastSign: AT } },
    ...{ pullRequests: of("pull-request", more), issues: of("issue", 0) },
    health: null,
  };
}
const page = (entries: readonly SnapshotEntry[], repo?: string): string =>
  statusPage(snapshot(entries), { now: AT, ...(repo === undefined ? {} : { repo }) });

/** What a reader sees: the text without markup. */
const words = (text: string): string =>
  text
    .replace(/<style>[^]*?<\/style>/u, "")
    .replace(/<[^>]*>/gu, " ")
    .replace(/\s+/gu, " ");

describe("status page", () => {
  it("says for one entry what it is, who has to act, why, since when and what to write", () => {
    const text = words(page([{ ...ENTRY, next: after(5), assumed: true }]));
    assert.match(text, /octo-org\/widgets#9 .*Needs a person · Pull request/u);
    assert.match(text, /A maintainer has to act\. It looks like this: A fixed sentence\./u);
    assert.match(
      text,
      /Since 1 d 1 h ago .*Hail looks again in 5 min .*What to do comment: bot:retry/u,
    );
  });

  it("shows no markup as text and leaves out what is not known", () => {
    const text = page([{ ...ENTRY, since: null, command: null }]);
    assert.equal(text.includes("&lt;"), false);
    assert.doesNotMatch(words(text), /Since|What to do|null|undefined|not known/iu);
  });

  it("tells the parts, the reviews of this version and shadow mode", () => {
    const review = { source: "internal", at: AT } as const;
    const text = words(
      page([
        {
          ...{ ...ENTRY, shadow: true },
          reviews: [
            { ...review, verdict: "pass", forThisHead: true },
            { ...review, source: "external", verdict: "changes", forThisHead: false },
          ],
        },
        {
          ...ISSUE,
          parts: [
            { number: 1, issue: 13, done: true },
            { number: 2, issue: null, done: false },
          ],
        },
        { ...ISSUE, number: 14, state: "waiting", parent: 12, part: 2, waitsFor: 13 },
      ]),
    );
    assert.match(text, /Hail only looks/u);
    assert.match(text, /Reviews of this version internal: passed/u);
    assert.doesNotMatch(text, /asks for changes/u);
    assert.match(text, /Parts 1: #13 , done; 2: not created yet/u);
    assert.match(text, /Waits for issue #13 .*Part 2 of issue #12/u);
  });

  it("puts what needs somebody first, then what runs, and knows every state", () => {
    const states = [...new Set([...STATUS_STATES, ...ISSUE_STATUS_STATES])];
    const text = words(page(states.map((state, number) => ({ ...ENTRY, state, number }))));
    const at = ["Needs somebody", "Running now", "Waiting", "Everything else"].map((heading) =>
      text.search(new RegExp(`${heading} \\d`, "u")),
    );
    assert.ok(at.every((place) => place > 0));
    assert.deepEqual(
      [...at].sort((a, b) => a - b),
      at,
    );
    assert.doesNotMatch(text, /undefined/u);
    assert.match(words(page([ISSUE])), /Needs somebody 0 Nothing waits for a person\./u);
  });

  it("escapes what comes from outside and has no script and no outside address", () => {
    const bad = `"><script>alert(1)</script><img src='https://example.com/x' onerror='a()'>`;
    const text = statusPage(snapshot([{ ...ENTRY, repository: bad, command: bad }, ENTRY]), {
      ...{ now: AT, title: bad, repo: bad },
    });
    assert.doesNotMatch(text, /<script|<img|<link|<form|<[^>]*\s(?:on\w+|src)=/iu);
    for (const [, target = ""] of text.matchAll(/href="([^"]*)"/gu))
      assert.match(target, /^(?:\?.*|\/item\?.*|\/health|\/copy)$/u);
  });

  it("filters by the exact name of a repository", () => {
    const both = [ENTRY, { ...ENTRY, repository: "octo-org/widgets-two", number: 77 }];
    const one = page(both, "octo-org/widgets");
    assert.match(words(one), /#9 /u);
    assert.doesNotMatch(words(one), /#77 /u);
    assert.match(one, /href="\?repo=octo-org%2Fwidgets" aria-current="page"/u);
    assert.match(words(page(both, "octo-org")), /Nothing of this repository is on this page\./u);
    const cut = words(statusPage(snapshot(both, 3), { now: AT, repo: "octo-org" }));
    assert.match(cut, /There is more that it does not show\./u);
  });

  it("links every card to its detail page and names the active run", () => {
    const linked = page([
      {
        ...ENTRY,
        state: "working",
        runs: [
          {
            job: "resolve",
            model: "model-x",
            effort: "high",
            startedAt: AT,
            endedAt: null,
            ended: "running",
            tokens: null,
            costUsd: null,
          },
        ],
      },
    ]);
    assert.match(
      linked,
      /href="\/item\?repo=octo-org%2Fwidgets&amp;kind=pull-request&amp;number=9"/u,
    );
    assert.match(words(linked), /At work: merge conflict · model-x · high/u);
  });

  it("says how many entries are missing", () => {
    assert.match(words(statusPage(snapshot([ENTRY], 40), { now: AT })), /40 more are not shown/u);
    assert.doesNotMatch(words(page([ENTRY])), /more are not shown/u);
    assert.match(words(page([])), /Hail works on nothing now\./u);
    const hidden = words(statusPage(snapshot([], 40), { now: AT }));
    assert.match(hidden, /nothing of it is shown on this page\. 40 more are not shown/u);
    assert.doesNotMatch(hidden, /works on nothing/u);
  });

  it("says that nothing waits for a person only when it shows everything", () => {
    const quiet = [{ ...ENTRY, state: "queued" }] as const;
    const at = (more: number): string => words(statusPage(snapshot(quiet, more), { now: AT }));
    assert.match(at(0), /Nothing waits for a person\./u);
    assert.doesNotMatch(at(1), /Nothing waits/u);
    assert.match(at(1), /Nothing of what this page shows waits for a person\./u);
  });

  it("marks an old snapshot, and shows no entry and no worker of one that is too old", () => {
    const at = (minutes: number): string =>
      words(statusPage(snapshot([ENTRY]), { now: after(minutes) }));
    assert.match(at(10), /Hail is running\..*A fixed sentence\./u);
    assert.match(at(11), /may be out of date.*A fixed sentence\./u);
    assert.doesNotMatch(at(11), /Hail is running/u);
    assert.match(at(61), /How things stand now is not known\. Hail last reported 1 h 1 min ago/u);
    assert.match(at(-5), /Hail is running\./u);
    assert.match(at(-6), /How things stand now is not known/u);
    assert.doesNotMatch(at(-6), /A fixed sentence|Hail is running/u);
    assert.doesNotMatch(at(61), /A fixed sentence|Hail is running|works on nothing/u);
  });

  it("calls a report that comes seldom late only after two were missed", () => {
    const seldom = { ...snapshot([ENTRY]), everySeconds: 1800 };
    const at = (minutes: number): string => words(statusPage(seldom, { now: after(minutes) }));
    assert.match(at(75), /Hail is running/u);
    assert.match(at(76), /may be out of date.*A fixed sentence\./u);
    assert.match(at(151), /How things stand now is not known/u);
  });

  it("uses the receiver arrival time for age, even when readAt is fresh", () => {
    const oldArrival = after(-61);
    const text = words(statusPage(snapshot([ENTRY]), { now: AT, arrivedAt: oldArrival }));
    assert.match(text, /How things stand now is not known\. Hail last reported 1 h 1 min ago/u);
    assert.doesNotMatch(text, /A fixed sentence|Hail is running|works on nothing/u);
  });

  it("allows exactly its own style", () => {
    const style = /<style>([^]*?)<\/style>/u.exec(page([ENTRY]))?.[1] ?? "";
    const hash = createHash("sha256").update(style, "utf8").digest("base64");
    assert.ok(STATUS_PAGE_CSP.includes(`style-src 'sha256-${hash}'`));
    assert.doesNotMatch(style, /&(?:lt|gt|amp|quot|#39);|url\(|@import/u);
    assert.doesNotMatch(page([ENTRY]), /\sstyle="/u);
  });
});
