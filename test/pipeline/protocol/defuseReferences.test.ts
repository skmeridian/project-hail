import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defuseReferences } from "../../../src/pipeline/protocol/defuseReferences.js";

/**
 * A shape a host can still link or close from. Independent of the helper, so
 * a change that stops defusing fails here.
 */
const STILL_LINKED =
  /(?:^|[^\w`])(?:#\d+|!\d+)|\bGH-\d+\b|\bAB#\d+\b|(?<![\w./:-])[\w./-]*\w[#!]\d+|\[(?:work_item|issue):|\/(?:issues|issue|pulls|pull|merge_requests|work_items|_workitems)\/\d+|https?:\/\/\S*(?:\/issues\/|\/pulls?\/|\/merge_requests\/|\/work_items\/|\/_workitems\/)/iu;

function once(text: string): string {
  const cleaned = defuseReferences(text);
  assert.equal(defuseReferences(cleaned), cleaned);
  assert.equal(cleaned.includes("\u200B"), false);
  assert.equal(cleaned.match(STILL_LINKED), null, cleaned);
  return cleaned;
}

describe("defuseReferences", () => {
  it("defuses the reference whatever words stand near it, and keeps CRLF", () => {
    const text = [
      "_fixes #12_",
      "**Fixes** #12",
      "fixes [#12](https://github.com/octo-org/widgets/issues/12)",
      "Fixes GH-12",
      "fixes\u00A0#8",
      "fixes : #9",
      "closing #3",
      "fixing #4",
      "implements #5",
      "Fixes issue #6",
      "see /work_items/7",
      "also /issues/9 and /pulls/8",
      "does not close #2",
    ].join("\r\n");
    const cleaned = once(`${text}\r\n`);
    assert.ok(cleaned.includes("\r\n"));
    assert.equal(cleaned.split("\r\n").length, 14);
    assert.match(cleaned, /_fixes issue 12_/u);
    assert.match(cleaned, /\*\*Fixes\*\* issue 12/u);
    assert.match(cleaned, /fixes \[issue 12\]\(issue 12\)/u);
    assert.match(cleaned, /Fixes issue 12/u);
    assert.match(cleaned, /fixes\u00A0issue 8/u);
    assert.match(cleaned, /fixes : issue 9/u);
    assert.match(cleaned, /closing issue 3/u);
    assert.match(cleaned, /fixing issue 4/u);
    assert.match(cleaned, /implements issue 5/u);
    assert.match(cleaned, /Fixes issue 6/u);
    assert.match(cleaned, /see work item 7/u);
    assert.match(cleaned, /also issue 9 and pull request 8/u);
    assert.match(cleaned, /does not close issue 2/u);
  });

  it("defuses a reference split from its keyword by a line break", () => {
    assert.equal(once("fixes\n#12"), "fixes\nissue 12");
    assert.equal(once("resolves\r\n#4"), "resolves\r\nissue 4");
    assert.equal(once("implements\r!7"), "implements\rmerge request 7");
  });

  it("defuses GitHub, GitLab, Gitea, Bitbucket and Azure DevOps forms", () => {
    const cleaned = once(
      [
        "Fixes octo-org/widgets#3",
        "See octo-org/widgets!6",
        "AB#11 and gh-14",
        "https://github.com/octo-org/widgets/pull/4",
        "https://gitlab.com/octo-org/widgets/-/issues/15",
        "https://gitlab.com/octo-org/widgets/-/merge_requests/6",
        "https://gitlab.com/octo-org/widgets/-/work_items/12",
        "https://gitea.com/octo-org/widgets/pulls/7",
        "https://bitbucket.org/octo-org/widgets/pull-requests/5.",
        "https://dev.azure.com/octo-org/widgets/_workitems/edit/11",
        "https://octo-org.visualstudio.com/widgets/_workitems/edit/13",
        "<https://git.example/octo-org/widgets/issues/2>",
      ].join("\n"),
    );
    assert.match(cleaned, /issue 3 in octo-org\/widgets/u);
    assert.match(cleaned, /merge request 6 in octo-org\/widgets/u);
    assert.match(cleaned, /work item 11/u);
    assert.match(cleaned, /issue 14/u);
    assert.match(cleaned, /pull request 4/u);
    assert.match(cleaned, /issue 15/u);
    assert.match(cleaned, /merge request 6/u);
    assert.match(cleaned, /work item 12/u);
    assert.match(cleaned, /pull request 7/u);
    assert.match(cleaned, /pull request 5\./u);
    assert.match(cleaned, /work item 13/u);
    assert.match(cleaned, /<issue 2>/u);
  });

  it("defuses a project in nested groups, a bare project, brackets and a URL without a scheme", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["Closes group/sub/repo#12", "Closes issue 12 in group/sub/repo"],
      ["Closes group/sub/repo!12", "Closes merge request 12 in group/sub/repo"],
      ["Closes a/b/c/d#3 and #4.", "Closes issue 3 in a/b/c/d and issue 4."],
      ["Closes /group/repo#5", "Closes issue 5 in /group/repo"],
      ["fixes widgets#12, widgets!7", "fixes issue 12 in widgets, merge request 7 in widgets"],
      ["_group/sub/repo#12_", "_issue 12 in group/sub/repo_"],
      ["closes [work_item:12]", "closes work item 12"],
      ["closes [issue:group/sub/repo/12]", "closes issue 12 in group/sub/repo"],
      ["closes github.com/octo-org/widgets/issues/12", "closes issue 12"],
      ["git.example.com:8443/a/b/c/-/merge_requests/9", "merge request 9"],
      ["AB#11", "work item 11"],
      ["Closes octo-org/.github#3", "Closes issue 3 in octo-org/.github"],
      ["Closes .github#3", "Closes issue 3 in .github"],
      ["Closes ../widgets#12", "Closes issue 12 in ../widgets"],
      ["a.b/c#1#2", "issue 1 in a.b/c issue 2"],
      ["fixes #1#2!3", "fixes issue 1 issue 2 merge request 3"],
    ];
    for (const [text, plain] of cases) assert.equal(once(text), plain);
    for (const text of ["https://example.com/page#12", "example.com/docs/page", "src/app.ts/12"]) {
      assert.equal(defuseReferences(text), text);
    }
  });

  it("changes nothing the second time, whatever stands together", () => {
    const parts = [
      "#1",
      "!2",
      "GH-3",
      "AB#4",
      "a",
      "/",
      ".",
      "_",
      "-",
      " ",
      "o/r",
      "issue ",
      "[issue:5]",
    ];
    for (const one of parts)
      for (const two of parts)
        for (const three of parts) {
          for (const four of parts) {
            const text = `${one}${two}${three}${four}`;
            const cleaned = defuseReferences(text);
            assert.equal(defuseReferences(cleaned), cleaned, text);
          }
        }
  });

  it("stays fast on a long text made to slow it down", () => {
    const started = performance.now();
    for (const part of ["a_", "a.", "a/", "a.b/", "[issue:a/"]) {
      defuseReferences(part.repeat(20_000));
    }
    assert.ok(performance.now() - started < 5_000);
  });

  it("leaves a colour with a letter, a file path, and ordinary prose alone, and no number in code", () => {
    const code = [
      "use `#fff` and `#123456` here",
      "```",
      "color: #123456;",
      "border: #1234;",
      "short: #123;",
      "see #12",
      "```",
      "and #123456 outside",
      "color: #fff",
    ].join("\n");
    const cleaned = defuseReferences(code);
    assert.equal(defuseReferences(cleaned), cleaned);
    assert.ok(cleaned.includes("`#fff`"));
    assert.ok(cleaned.includes("`issue 123456`"));
    assert.ok(cleaned.includes("color: issue 123456;"));
    assert.ok(cleaned.includes("border: issue 1234;"));
    assert.ok(cleaned.includes("short: issue 123;"));
    assert.match(cleaned, /see issue 12/u);
    assert.match(cleaned, /and issue 123456 outside/u);
    assert.match(cleaned, /color: #fff/u);
    for (const text of [
      "close the door",
      "the resolution is fine",
      "fixed the helper",
      "src/issues/12",
      "https://example.com/docs/page",
      "#fff",
      "#abc",
      "",
      "\r\n",
      "keep\u200Bthis",
    ]) {
      assert.equal(defuseReferences(text), text, JSON.stringify(text));
    }
  });
});
