import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_FORGE_PERMISSION_ROLES } from "../../../src/authz/roles.js";
import { requestCounts } from "../../../src/pipeline/gate/changeRequests.js";
import { accountRole } from "../../../src/pipeline/handlers/accountRole.js";
import { BOB, createHarness } from "./harness.js";

describe("the role of a reviewer where the code host offers no permission lookup at all", () => {
  for (const [setting, forgePermission, unread] of [
    ["off", null, false],
    ["on", DEFAULT_FORGE_PERMISSION_ROLES, true],
  ] as const) {
    it(`is not known to be without write access, with forge_permission ${setting}`, async () => {
      const h = createHarness({ overrides: { permissions: () => undefined } });
      const { ref: pr } = h.addOptedInPr();
      assert.ok(h.settings !== null);
      const { authz } = h.settings;
      const settings = {
        ...h.settings,
        authz: { ...authz, sources: { ...authz.sources, forgePermission } },
      };
      const known = { permissions: undefined, roles: new Map() };
      const scope = { host: h.host, repo: pr.repo, pr, settings, epoch: 1, ...known };
      const role = await accountRole(h.deps, scope, { actor: BOB, reviewId: "1" });
      assert.deepEqual(role, {
        ...{ unread, writes: "unread", listed: false },
        ...{ trusted: false, mayLift: false, mayApprove: false },
      });
      assert.ok(requestCounts({ ...role, writes: role.writes ?? "unread" }, "writers"));
    });
  }
});
