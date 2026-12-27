import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig, formatConfigCheck } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

describe("hail config check, for a fixer whose claims nothing can test", () => {
  const check = (more: Record<string, unknown>, repo: Record<string, unknown> = {}) => {
    const second = { type: "status-check", check: "second-opinion", source: "app:4242" };
    const base = minimal({ reviewers: { second } });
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

  it("warns instead when another program merges and an external reviewer opens threads", () => {
    const publish = { enabled: true, clear: "hail/clear" };
    const other = {
      checks: { publish },
      merge: { mode: "manual" },
      review: { external: "advisory" },
      external_review: { reviewers: ["second"] },
    };
    const warned = (more: Record<string, unknown>) =>
      check(more).warnings.filter(({ path }) => path.endsWith("checks.claim_tests"));
    const [warning, ...others] = warned(other);
    assert.deepEqual(others, []);
    assert.match(warning?.message ?? "", /closes no thread.*checks\.publish\.clear.*waits/u);
    assert.deepEqual(notes(other), []);
    assert.deepEqual(warned({ ...other, checks: { publish, claim_tests: [entry] } }), []);
    assert.deepEqual(warned({ ...other, review: { external: "off" } }), []);
    assert.equal(notes({ ...other, review: { external: "off" } }).length, 1);
  });

  it("says nothing with claim tests, without a fixer or for a repository that is off", () => {
    assert.deepEqual(notes({ checks: { claim_tests: [entry] } }), []);
    assert.deepEqual(notes({ fix: { enabled: false } }), []);
    assert.deepEqual(notes({}, { mode: "off" }), []);
  });
});
