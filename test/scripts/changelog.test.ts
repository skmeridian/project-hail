import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkChangelogEdit,
  foldFragments,
  isFragmentName,
  parseFragment,
} from "../../scripts/changelog/fold.js";

const lines = (...parts: string[]): string => parts.join("\n");

const changelog = lines(
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Fixed",
  "",
  "- An earlier fix.",
  "",
  "### Added",
  "",
  "- An earlier addition.",
  "",
  "## [0.1.0]",
  "",
  "### Added",
  "",
  "- A released addition.",
  "",
  "[Unreleased]: https://example.invalid/compare",
  "",
);

describe("parseFragment", () => {
  it("reads the category from the first line and joins continuation lines", () => {
    const parsed = parseFragment({
      name: "widget-cache.md",
      text: "Added: a cache for widgets,\nbounded by size.\n",
    });
    assert.deepEqual(parsed.problems, []);
    assert.deepEqual(parsed.entries, [
      { category: "Added", text: "a cache for widgets, bounded by size." },
    ]);
  });

  it("reads several entries and accepts CRLF", () => {
    const parsed = parseFragment({
      name: "two.md",
      text: "Fixed: one thing.\r\n\r\nChanged: another thing.\r\n",
    });
    assert.deepEqual(parsed.problems, []);
    assert.deepEqual(
      parsed.entries.map((entry) => entry.category),
      ["Fixed", "Changed"],
    );
  });

  it("keeps a colon inside the text and a non-category word at a line start", () => {
    const parsed = parseFragment({
      name: "colon.md",
      text: "Changed: the rule is now this: fail closed.\nNote: still one entry.\n",
    });
    assert.deepEqual(parsed.entries, [
      { category: "Changed", text: "the rule is now this: fail closed. Note: still one entry." },
    ]);
  });

  it("reports an unknown category, an empty fragment, an empty entry and a bad name", () => {
    const problemsOf = (name: string, text: string): readonly string[] =>
      parseFragment({ name, text }).problems;
    assert.equal(problemsOf("a.md", "Improved: something\n").length, 1);
    assert.equal(problemsOf("a.md", "- Added: with a bullet\n").length, 1);
    assert.equal(problemsOf("a.md", "\n\n").length, 1);
    assert.equal(problemsOf("a.md", "Added:\n").length, 1);
    assert.equal(problemsOf("Mixed_Case.md", "Added: fine text\n").length, 1);
    assert.equal(problemsOf("notes.txt", "Added: fine text\n").length, 1);
  });

  it("does not treat the README as a fragment", () => {
    assert.equal(isFragmentName("README.md"), false);
    assert.equal(isFragmentName("widget-cache.md"), true);
  });
});

describe("foldFragments", () => {
  it("appends to the matching Unreleased section and leaves released sections alone", () => {
    const result = foldFragments(changelog, [
      { name: "b.md", text: "Added: second new thing.\n" },
      { name: "a.md", text: "Added: first new thing.\n\nFixed: a new fix.\n" },
    ]);
    assert.deepEqual(result.problems, []);
    assert.equal(result.entries, 3);
    assert.equal(
      result.changelog,
      lines(
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "### Fixed",
        "",
        "- An earlier fix.",
        "- a new fix.",
        "",
        "### Added",
        "",
        "- An earlier addition.",
        "- first new thing.",
        "- second new thing.",
        "",
        "## [0.1.0]",
        "",
        "### Added",
        "",
        "- A released addition.",
        "",
        "[Unreleased]: https://example.invalid/compare",
        "",
      ),
    );
  });

  it("creates a missing section at the end of Unreleased", () => {
    const result = foldFragments(changelog, [{ name: "s.md", text: "Security: a hardening.\n" }]);
    const text = result.changelog;
    const security = text.indexOf("### Security\n\n- a hardening.\n\n## [0.1.0]");
    assert.ok(security > text.indexOf("- An earlier addition."));
  });

  it("works when Unreleased is empty and is followed only by link references", () => {
    const empty = lines(
      "# Changelog",
      "",
      "## [Unreleased]",
      "",
      "[Unreleased]: https://example.invalid/x",
      "",
    );
    const result = foldFragments(empty, [{ name: "a.md", text: "Added: a thing.\n" }]);
    assert.equal(
      result.changelog,
      lines(
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "### Added",
        "",
        "- a thing.",
        "",
        "[Unreleased]: https://example.invalid/x",
        "",
      ),
    );
  });

  it("keeps CRLF line endings", () => {
    const crlf = changelog.replaceAll("\n", "\r\n");
    const result = foldFragments(crlf, [{ name: "a.md", text: "Added: a thing.\r\n" }]);
    assert.ok(result.changelog.includes("- An earlier addition.\r\n- a thing.\r\n"));
    assert.equal(/[^\r]\n/.test(result.changelog), false);
  });

  it("changes nothing when a fragment is invalid or Unreleased is missing", () => {
    const invalid = foldFragments(changelog, [
      { name: "good.md", text: "Added: a thing.\n" },
      { name: "bad.md", text: "Whatever: a thing.\n" },
    ]);
    assert.equal(invalid.changelog, changelog);
    assert.equal(invalid.entries, 0);
    assert.equal(invalid.problems.length, 1);

    const noSection = foldFragments("# Changelog\n", [{ name: "a.md", text: "Added: a thing.\n" }]);
    assert.equal(noSection.changelog, "# Changelog\n");
    assert.equal(noSection.problems.length, 1);
  });

  it("returns the changelog unchanged when there is nothing to fold", () => {
    const result = foldFragments(changelog, []);
    assert.equal(result.changelog, changelog);
    assert.deepEqual(result.problems, []);
  });
});

describe("checkChangelogEdit", () => {
  it("accepts a change that adds a fragment and leaves CHANGELOG.md alone", () => {
    assert.deepEqual(checkChangelogEdit("A\tchangelog.d/widget-cache.md\nM\tsrc/util/x.ts\n"), []);
  });

  it("refuses a direct edit of CHANGELOG.md", () => {
    assert.equal(checkChangelogEdit("M\tCHANGELOG.md\nM\tsrc/util/x.ts\n").length, 1);
    assert.equal(checkChangelogEdit("M\tCHANGELOG.md\r\nA\tchangelog.d/a.md\r\n").length, 1);
  });

  it("accepts a fold: CHANGELOG.md changes and fragments are removed", () => {
    assert.deepEqual(checkChangelogEdit("M\tCHANGELOG.md\nD\tchangelog.d/widget-cache.md\n"), []);
  });

  it("does not count removing the README or a file elsewhere as a fold", () => {
    assert.equal(checkChangelogEdit("M\tCHANGELOG.md\nD\tchangelog.d/README.md\n").length, 1);
    assert.equal(checkChangelogEdit("M\tCHANGELOG.md\nD\tdocs/changelog.d/a.md\n").length, 1);
  });

  it("is not triggered by another file named CHANGELOG.md", () => {
    assert.deepEqual(checkChangelogEdit("M\tdocs/CHANGELOG.md\n"), []);
  });
});
