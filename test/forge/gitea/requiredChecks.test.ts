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
  json: { protected: true, enable_status_check: true, status_check_contexts: contexts },
});

describe("the checks Gitea and Forgejo require for a branch", () => {
  it("are the contexts of the branch, a pattern where the forge has one", async () => {
    assert.deepEqual(await read(protectedBy(["ci/build", "e2e/*"])), {
      checks: [{ name: "ci/build" }, { name: "e2e/*", pattern: true }],
      unread: null,
    });
  });

  it("are every status when checks are on and none is named", async () => {
    for (const none of [[], null]) {
      assert.deepEqual((await read(protectedBy(none))).checks, [{ name: "*", pattern: true }]);
    }
  });

  it("are none only when the forge says so", async () => {
    const off = { protected: true, enable_status_check: false, status_check_contexts: ["old"] };
    for (const json of [{ protected: false }, off]) {
      assert.deepEqual(await read({ json }), { checks: [], unread: null });
    }
  });

  it("are unread when refused, incomplete or in a pattern Hail does not know", async () => {
    for (const answer of [
      { error: new HostError("forbidden", "refused", 403) },
      { json: {} },
      { json: { protected: true } },
      { json: { protected: true, enable_status_check: true } },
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
