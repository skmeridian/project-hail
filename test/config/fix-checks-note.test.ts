import assert from "node:assert/strict";
import { test } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

/** The notes on the checks before a push, as `<setting>: <message>`. */
function notes(more: Record<string, unknown>, repo: Record<string, unknown> = {}): string[] {
  const base = minimal();
  const defaults = { ...(base["defaults"] as Record<string, unknown>), ...more };
  const found = checkConfig({ ...base, defaults, repos: { "octo-org/widgets": repo } });
  assert.equal(found.ok, true, JSON.stringify(found.problems));
  return found.notes
    .filter(({ path }) => /checks\.commands$|verify_checks$/u.test(path))
    .map(({ path, message }) => `${path}: ${message}`);
}
const commands = [{ name: "lint", run: ["pnpm", "lint"] }];

test("hail config check says when nothing runs before a fix is pushed", () => {
  const [empty, ...more] = notes({});
  assert.deepEqual(more, []);
  assert.match(empty ?? "", /checks\.commands: is empty, so Hail runs nothing before it pushes/u);
  const [off, ...others] = notes({ checks: { commands }, fix: { verify_checks: false } });
  assert.deepEqual(others, []);
  assert.match(off ?? "", /fix\.verify_checks: is false, so Hail runs nothing/u);
});

test("it says nothing with commands, without a fixer or for a repository that is off", () => {
  assert.deepEqual(notes({ checks: { commands } }), []);
  assert.deepEqual(notes({ fix: { enabled: false } }), []);
  assert.deepEqual(notes({}, { mode: "off" }), []);
});
