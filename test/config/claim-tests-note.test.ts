import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig, formatConfigCheck } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

describe("hail config check, for a fixer whose claims nothing can test", () => {
  const check = (more: Record<string, unknown>, repo: Record<string, unknown> = {}) => {
    const base = minimal();
    const defaults = { ...(base["defaults"] as Record<string, unknown>), ...more };
    const found = checkConfig({ ...base, defaults, repos: { "octo-org/widgets": repo } });
    assert.equal(found.ok, true, JSON.stringify(found.problems));
    return found;
  };
  const notes = (more: Record<string, unknown>, repo?: Record<string, unknown>) =>
    check(more, repo).notes.filter(({ path }) => path.endsWith("checks.claim_tests"));
  const entry = { files: ["test/**"], run: ["r", "{file}", "{name}", "{report}"], report: "junit" };

  it("notes it, says what it means and where to look, and does not warn", () => {
    const [note, ...others] = notes({});
    assert.deepEqual(others, []);
    assert.match(note?.message ?? "", /unproven.*does not stop a merge.*examples\/full\.yaml/u);
    assert.ok(check({}).warnings.every(({ path }) => !path.endsWith("claim_tests")));
    assert.match(formatConfigCheck(check({})), /checks\.claim_tests: is empty/u);
  });

  it("says nothing with claim tests, without a fixer or for a repository that is off", () => {
    assert.deepEqual(notes({ checks: { claim_tests: [entry] } }), []);
    assert.deepEqual(notes({ fix: { enabled: false } }), []);
    assert.deepEqual(notes({}, { mode: "off" }), []);
  });
});
