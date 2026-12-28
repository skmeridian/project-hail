import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkConfig } from "../../src/config/check.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("docs/setup.md", () => {
  it("the install configuration loads, and a worker can start", async () => {
    const page = await readFile(path.join(root, "docs", "setup.md"), "utf8");
    const blocks = [...page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map((match) => match[1]);
    const text = blocks.find((block) => block?.startsWith("# Permanent install."));
    assert.ok(text, "the page has one install configuration");
    const check = checkConfig(text);
    assert.equal(check.ok, true, check.problems.map((issue) => issue.message).join("\n"));
    assert.deepEqual(check.startProblems, []);
    assert.deepEqual(
      check.warnings.map((issue) => `${issue.path}: ${issue.message}`),
      [],
    );
  });
});
