import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGiteaReads } from "../../../src/forge/gitea/reads.js";
import { HostError } from "../../../src/forge/types.js";
import type { RequiredChecks } from "../../../src/forge/types.js";
import { R, repo, stubContext } from "./stubTransport.js";

type Answer = { readonly json: unknown } | { readonly error: Error };

function read(branch: Answer, admin = false): Promise<RequiredChecks> {
  const { context, transport } = stubContext();
  transport.on("GET", `${R}/branches/main`, branch);
  transport.on("GET", R, { json: { permissions: { admin } } });
  return createGiteaReads(context).checks.requiredFor(repo, "main");
}
const protectedBy = (contexts: unknown): Answer => ({
  json: {
    ...{ protected: true, required_approvals: 0 },
    ...{ enable_status_check: true, status_check_contexts: contexts },
  },
});

describe("the checks Gitea and Forgejo require for a branch", () => {
  it("are the contexts of the branch, a pattern where the forge has one", async () => {
    const { checks, unread } = await read(protectedBy(["ci/build", "e2e/*"]));
    assert.deepEqual(checks, [{ name: "ci/build" }, { name: "e2e/*", pattern: true }]);
    assert.equal(unread, null);
  });

  it("are every status when checks are on and none is named", async () => {
    for (const none of [[], null]) {
      assert.deepEqual((await read(protectedBy(none))).checks, [{ name: "*", pattern: true }]);
    }
  });

  it("are none only when the forge says so", async () => {
    assert.deepEqual(await read({ json: { protected: false } }), { checks: [], unread: null });
    const off = { enable_status_check: false, status_check_contexts: ["old"] };
    const { checks, unread } = await read({
      json: { protected: true, required_approvals: 0, ...off },
    });
    assert.deepEqual([checks, unread], [[], null]);
  });

  it("come with the approvals, and with the rest of the protection as not shown", async () => {
    const json = { protected: true, required_approvals: 2, enable_status_check: false };
    for (const admin of [false, true]) {
      const { leftToHost } = await read({ json }, admin);
      const [left, ...others] = leftToHost ?? [];
      assert.ok(left !== undefined && others.length === 0);
      assert.deepEqual(left.rules, ["branch protection, details not shown"]);
      assert.equal(left.terms?.approvals, 2);
      // Never "bound": the forge does not say it.
      assert.deepEqual([left.mayBypass, left.confirmable], [admin ? true : null, false]);
    }
  });

  it("are unread when refused, incomplete or in a pattern Hail does not know", async () => {
    for (const answer of [
      { error: new HostError("forbidden", "refused", 403) },
      { json: {} },
      { json: { protected: true } },
      { json: { protected: true, required_approvals: 0, enable_status_check: true } },
      { json: { protected: true, enable_status_check: false } },
      protectedBy("ci/build"),
      protectedBy(["ci/{a,b}"]),
      protectedBy(["ci/[ab]"]),
      protectedBy([7]),
    ]) {
      const unread = {
        parts: [{ rules: "branch protection", permission: "read:repository" }],
        mayBypass: null,
      };
      assert.deepEqual(await read(answer), { checks: [], unread });
      assert.equal((await read(answer, true)).unread?.mayBypass, true);
    }
  });

  it("throws what passes by itself", async () => {
    const down = new HostError("transient", "down", 502);
    await assert.rejects(read({ error: down }), down);
  });
});
