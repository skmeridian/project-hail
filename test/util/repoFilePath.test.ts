import assert from "node:assert/strict";
import { it } from "node:test";

import { isRepoFilePath } from "../../src/util/repoFilePath.js";

it("accepts a path inside the repository and nothing that could leave it or a line", () => {
  for (const path of ["AGENTS.md", "docs/agent rules.md", ".github/a..b.md", "Ünicode/é.md"]) {
    assert.equal(isRepoFilePath(path), true, path);
  }
  for (const path of [
    ...["", "/AGENTS.md", "docs/", "a//b", "..", "../x", "a/../../user", "./a", "a/./b", "a/ /b"],
    ...["a\\..\\b", "a\nb", "a`b", "a\0b", "a\u2028b", "a\u202eb", "x".repeat(301)],
  ]) {
    assert.equal(isRepoFilePath(path), false, JSON.stringify(path));
  }
});
