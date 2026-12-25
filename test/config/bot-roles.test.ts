import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

/** What the check warns about roles when `foreign` are listed as bots and `repo` is the repository. */
const warnings = (foreign: readonly string[], repo: Raw = {}): string[] => {
  const base = minimal({ repos: { "octo-org/widgets": repo } });
  const forge = { ...(base["forges"] as { main: Raw }).main, foreign_bots: foreign };
  const check = checkConfig({ ...base, forges: { main: forge } });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  return check.warnings.filter(({ message }) => message.includes("never holds")).map((w) => w.path);
};

describe("what hail config check says about a bot with a role", () => {
  it("warns about a foreign bot and Hail's own account among those who hold a role", () => {
    const maintainers = 'repos["octo-org/widgets"].trust.maintainers';
    assert.deepEqual(warnings(["1001"]), [maintainers]);
    assert.deepEqual(warnings([], { trust: { maintainers: ["1001", "4000"] } }), [maintainers]);
    assert.deepEqual(warnings(["7007"], { authz: { roles: { operator: { users: ["7007"] } } } }), [
      'repos["octo-org/widgets"].authz.roles.operator.users',
    ]);
  });

  it("says nothing about other accounts, or about a repository that is off", () => {
    assert.deepEqual(warnings(["7007"]), []);
    assert.deepEqual(warnings(["1001"], { mode: "off" }), []);
  });
});
