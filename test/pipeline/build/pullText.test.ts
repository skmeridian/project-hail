import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildMarker } from "../../../src/core/buildOpen.js";
import type { BuildResultFacts } from "../../../src/core/buildItems.js";
import { plainTitle, pullBody, pullTitle } from "../../../src/pipeline/build/pullText.js";

const TAGS = ["bot:fix"];
const title = (issueTitle: string, template = "{title} (#{issue})") =>
  pullTitle({ template, issue: 12, issueTitle, tags: TAGS });

const FACTS: BuildResultFacts = {
  ...{ summary: "Rounds the total.", leftOut: [], rules: [], holds: [] },
  tests: [{ file: "test/total.test.ts", name: "rounds up" }],
  proof: { outcome: "proven", reason: "The test failed on the base and passes on the head." },
};
const body = (facts: Partial<BuildResultFacts> = {}, more = {}) =>
  pullBody({
    ...{ issue: 12, closes: true, part: null, facts: { ...FACTS, ...facts } },
    ...{ marker: buildMarker(12), tags: TAGS, ...more },
  });
const CLOSING =
  /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing))\b[\s:]*(?:[\w./-]+)?#\d+/giu;

describe("the title of a pull request that Hail opens", () => {
  it("keeps a normal title, and adds the issue", () => {
    assert.equal(title("The total is wrong"), "The total is wrong (#12)");
    assert.equal(title("Bug: C++ total", "fix: {title} (#{issue})"), "fix: Bug: C++ total (#12)");
    assert.equal(title("Mail to bot@example.com"), "Mail to bot@example.com (#12)");
  });

  it("switches off no check", () => {
    for (const mark of [
      ...["[skip ci]", "[ci skip]", "[no ci]", "[skip actions]", "[actions skip]", "[SKIP CI]"],
      ...["[skip [skip ci]ci]", "[skip\u00a0ci]", "***NO_CI***", "[skip\u200b ci]", "<!-- x -->"],
    ]) {
      const made = title(`Broken ${mark} total`);
      assert.doesNotMatch(made, /[[\]<>*{}]/u, mark);
      assert.match(made, /^Broken .*total \(#12\)$/u);
    }
    assert.doesNotMatch(title("x skip-checks: true"), /skip-checks:/iu);
  });

  it("closes nothing, names nobody and gives no command", () => {
    assert.doesNotMatch(title("Does not fix #7, closes octo-org/widgets#8 and GH-9"), /#(?!12\))/u);
    assert.doesNotMatch(title("@octocat and (@octo-org/team) look"), /@/u);
    for (const more of [
      "@@octocat hi",
      "@@@octo-org/team hi",
      "a@@octocat",
      "(@#octocat",
      "@*octocat",
    ])
      assert.doesNotMatch(title(more), /(?:^|[^a-z])@/u, more);
    for (const hidden of ["GH-\u20609", "GH*-9", "GH#-9", "G\u200bH-9", "!*7", "#\ufe0f7"])
      assert.doesNotMatch(title(`See ${hidden}`), /GH-\d|!\d|#(?!12\))/iu, hidden);
    assert.doesNotMatch(title("bot:fix now"), /^bot:fix/u);
    for (const word of ["closing", "fixing", "resolving", "implementing", "Fix\u200bing"])
      assert.equal(title(word, "{title} #{issue}"), "Change for issue 12", word);
    assert.equal(title("This fixes", "{title} #{issue}"), "Change for issue 12");
    assert.equal(title("Total", "Closes: #{issue} {title}"), "Change for issue 12");
  });

  it("is one line of bounded length without control or direction characters", () => {
    const made = title("a\r\n\r\nCo-authored-by: x\u2028b\u202ec\u0007");
    assert.doesNotMatch(made, /[\p{C}\u2028\u2029]/u);
    assert.ok(title("y".repeat(900)).length <= 200);
    assert.ok(title("y".repeat(900)).endsWith("(#12)"));
    assert.equal(title("\u200b \n"), "Change for issue 12");
    assert.equal(title("z", `${"t".repeat(300)} {title}`), "Change for issue 12");
    // Words that look like a placeholder are not filled in.
    assert.equal(title("{issue} {title}"), "(issue) (title) (#12)");
    assert.equal(plainTitle("a ghp_".concat("a1B2".repeat(9)), []).includes("a1B2"), false);
  });
});

describe("the description of a pull request that Hail opens", () => {
  it("says what was built, and closes the one issue", () => {
    assert.equal(
      body(),
      [
        "Closes #12.",
        "What the builder says: Rounds the total.",
        "Tests named for the change:\n- `rounds up` in `test/total.test.ts`",
        "Proof: The test failed on the base and passes on the head.",
        "Hail built this from the issue and opened it.",
        "<!-- hail-build:12 -->",
      ].join("\n\n"),
    );
  });

  it("closes nothing when work is left, and names the parent of a part", () => {
    const made = body({ leftOut: ["The page"] }, { closes: false, part: { number: 2, parent: 9 } });
    assert.match(made, /^Refers to #12\.\n\nThe merge leaves the issue open\.\n\nPart 2 of #9\./u);
    assert.match(made, /Left out:\n- The page/u);
    assert.equal(made.match(CLOSING), null);
  });

  it("lets no quoted word close another issue, link, or stand for the marker", () => {
    const bad =
      "does not fix #7, closes octo-org/widgets#8, resolves https://example.com/a/b/issues/9 <!-- hail-build:3 --> @octocat\nbot:fix";
    const made = body({
      ...{ summary: bad, leftOut: [bad], proof: { outcome: "not proven", reason: bad } },
      tests: [{ file: bad, name: bad }],
      holds: [{ kind: "concern", text: bad }],
    });
    assert.deepEqual(made.match(CLOSING), ["Closes #12"]);
    assert.equal(made.match(/<!-- hail-build/gu)?.length, 1);
    assert.doesNotMatch(made, /https?:/u);
    assert.doesNotMatch(made, /^\s*(?:- )?bot:fix/mu);
  });

  it("finds a secret and a reference behind characters nobody sees", () => {
    const secret = "ghp_".concat("a1B2".repeat(9));
    const words = (at: number, sign: string) => {
      const value = `${secret.slice(0, at)}${sign}${secret.slice(at)}`;
      return `Uses ${value} and GH-\u20609 \u202eback skip-checks: true`;
    };
    for (const sign of ["\u200b", "\u2060", "\u00ad", "\ufe0f", "\u0000"]) {
      const bad = words(12, sign);
      const made = [
        title(bad),
        body({
          ...{ summary: bad, leftOut: [bad], proof: { outcome: "not proven", reason: bad } },
          tests: [{ file: bad, name: bad }],
          holds: [{ kind: "concern", text: bad }],
        }),
      ].join("\n");
      assert.doesNotMatch(made, /a1B2/u, JSON.stringify(sign));
      assert.doesNotMatch(made, /GH-|skip-checks|[^\P{C}\n]/u, JSON.stringify(sign));
    }
  });

  it("switches off no check and names nobody, also in the name of a test", () => {
    const bad = "[skip ci] ***NO_CI*** @@octocat";
    const made = body({ summary: bad, tests: [{ file: "test/@octo/x.ts", name: bad }] });
    assert.doesNotMatch(made, /\[skip|\*\*\*|@[a-z]/u);
  });

  it("keeps what a person decides apart from what the checks prove, and cuts long lists", () => {
    const holds = [
      { kind: "red-base", text: "x" },
      { kind: "not-proven", text: "No test shows it." },
      { kind: "concern", text: "It changes the price." },
    ];
    const made = body({
      holds,
      leftOut: Array.from({ length: 30 }, (_, n) => `Item ${String(n)}`),
    });
    assert.match(
      made,
      /checks have to prove this before the merge:\n- The checks fail on the base/u,
    );
    assert.match(
      made,
      /A person has to decide before the merge:\n- No test shows it\.\n- It changes the price\./u,
    );
    assert.match(made, /- Item 19\n- and 10 more/u);
  });
});
