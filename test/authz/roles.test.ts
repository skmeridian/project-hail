import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited } from "../../src/forge/types.js";
import { DEFAULT_PERMISSION_MATRIX, authorize } from "../../src/authz/matrix.js";
import { askedOnce, readRole, readRoleFacts } from "../../src/authz/roleReader.js";
import { DEFAULT_FORGE_PERMISSION_ROLES, NO_ROLE_SOURCES } from "../../src/authz/roles.js";
import { isBotIdentity, resolveRole } from "../../src/authz/roles.js";
import { ACTIONS } from "../../src/authz/types.js";
import type { ForgePermission, Role, RoleFacts, RoleSources } from "../../src/authz/types.js";
import { FakePermissionLookup } from "../fakes/permissionLookup.js";

import {
  LIVE_SOURCES,
  NO_FACTS,
  REPO,
  SOURCES,
  UNREADABLE,
  alice,
  bob,
  carol,
  hailBot,
  hailOperator,
  mallory,
  ok,
} from "./support.js";

function facts(permission: ForgePermission | "unreadable" | null, team?: boolean | "unreadable") {
  const result: RoleFacts = {
    forgePermission:
      permission === null ? null : permission === "unreadable" ? UNREADABLE : ok(permission),
    teams:
      team === undefined
        ? []
        : [{ team: "widget-maintainers", member: team === "unreadable" ? UNREADABLE : ok(team) }],
  };
  return result;
}

describe("resolveRole", () => {
  it("grants nothing to anyone when no source is configured", () => {
    for (const actor of [alice, bob, carol, mallory, hailBot]) {
      assert.equal(resolveRole(actor, NO_ROLE_SOURCES, facts("admin", true)).role, "none");
    }
  });

  it("reads explicit lists", () => {
    assert.deepEqual(resolveRole(alice, SOURCES, NO_FACTS), {
      role: "maintainer",
      source: "explicit",
      unreadable: [],
    });
    assert.equal(resolveRole(bob, SOURCES, NO_FACTS).role, "contributor");
    assert.equal(resolveRole(carol, SOURCES, NO_FACTS).role, "operator");
    assert.deepEqual(resolveRole(mallory, SOURCES, NO_FACTS), {
      role: "none",
      source: "none",
      unreadable: [],
    });
  });

  it("keys on the account id, never the login", () => {
    // Renamed account: same id, new login. It keeps its role.
    assert.equal(
      resolveRole({ id: alice.id, login: "alice-renamed" }, SOURCES, NO_FACTS).role,
      "maintainer",
    );
    // The old login registered again by someone else: new id. It inherits nothing.
    assert.equal(resolveRole({ id: "u-777", login: "alice" }, SOURCES, NO_FACTS).role, "none");
    // A login that happens to equal a listed id is not that account.
    assert.equal(resolveRole({ id: "u-778", login: alice.id }, SOURCES, NO_FACTS).role, "none");
    // Ids are opaque: no case folding.
    assert.equal(resolveRole({ id: "U-101", login: "alice" }, SOURCES, NO_FACTS).role, "none");
    // No id, no role, even when the empty id is listed.
    const blank: RoleSources = { ...SOURCES, users: { ...SOURCES.users, maintainer: [""] } };
    assert.equal(resolveRole({ id: "", login: "alice" }, blank, facts("admin", true)).role, "none");
  });

  it("maps every forge permission level", () => {
    const table: [ForgePermission, Role][] = [
      ["admin", "maintainer"],
      ["maintain", "maintainer"],
      ["write", "contributor"],
      ["triage", "none"],
      ["read", "none"],
      ["none", "none"],
    ];
    for (const [permission, role] of table) {
      assert.equal(resolveRole(mallory, LIVE_SOURCES, facts(permission)).role, role, permission);
    }
    assert.equal(
      resolveRole(mallory, LIVE_SOURCES, facts("owner" as ForgePermission)).role,
      "none",
    );
  });

  it("ignores a forge permission when that source is off", () => {
    assert.equal(resolveRole(mallory, SOURCES, facts("admin")).role, "none");
  });

  it("treats an unreadable permission or membership as granting nothing", () => {
    assert.deepEqual(resolveRole(mallory, LIVE_SOURCES, facts("unreadable", "unreadable")), {
      role: "none",
      source: "none",
      unreadable: ["forge-permission", "team"],
    });
    // A source that was read still counts.
    assert.equal(resolveRole(alice, LIVE_SOURCES, facts("unreadable")).role, "maintainer");
    assert.equal(resolveRole(mallory, LIVE_SOURCES, facts("unreadable", true)).role, "maintainer");
  });

  it("reads team membership only for configured teams that were looked up", () => {
    assert.equal(resolveRole(mallory, LIVE_SOURCES, facts("none", true)).source, "team");
    assert.equal(resolveRole(mallory, LIVE_SOURCES, facts("none", false)).role, "none");
    assert.equal(resolveRole(mallory, LIVE_SOURCES, facts("none")).role, "none");
    const other: RoleFacts = {
      forgePermission: null,
      teams: [{ team: "admins", member: ok(true) }],
    };
    assert.equal(resolveRole(mallory, LIVE_SOURCES, other).role, "none");
  });

  it("takes the highest role any source grants", () => {
    assert.equal(resolveRole(bob, LIVE_SOURCES, facts("admin")).role, "maintainer");
    assert.equal(resolveRole(carol, LIVE_SOURCES, facts("read", true)).role, "operator");
    assert.equal(resolveRole(alice, LIVE_SOURCES, facts("write")).source, "explicit");
  });

  it("gives a blocked login and a bot identity no role whatever else is true", () => {
    const blocked: RoleSources = { ...LIVE_SOURCES, blocked: [alice.id] };
    assert.deepEqual(resolveRole(alice, blocked, facts("admin", true)), {
      role: "none",
      source: "blocked",
      unreadable: [],
    });
    const listedBot: RoleSources = {
      ...LIVE_SOURCES,
      users: { ...LIVE_SOURCES.users, maintainer: [alice.id, hailBot.id, hailOperator.id] },
    };
    assert.equal(resolveRole(hailBot, listedBot, facts("admin", true)).source, "bot");
    assert.equal(resolveRole(hailOperator, listedBot, NO_FACTS).source, "bot");
    // A listed bot stays a bot after a rename; a new account taking its login is not one.
    assert.equal(isBotIdentity({ id: hailOperator.id, login: "renamed" }, listedBot), true);
    assert.equal(isBotIdentity({ id: "u-779", login: "hail-operator" }, listedBot), false);
    assert.equal(isBotIdentity({ ...alice, isBot: false }, listedBot), false);
  });
});

describe("readRoleFacts", () => {
  it("reads the permission and each configured team once", async () => {
    const lookup = new FakePermissionLookup();
    lookup.setPermission(mallory.id, "write");
    lookup.setTeamMember("widget-maintainers", mallory.id, true);
    const sources: RoleSources = {
      ...LIVE_SOURCES,
      teams: [...LIVE_SOURCES.teams, { team: "widget-maintainers", role: "contributor" }],
    };
    const read = await readRoleFacts(lookup, sources, { actor: mallory, repo: REPO });
    assert.deepEqual(read, {
      forgePermission: ok("write"),
      teams: [{ team: "widget-maintainers", member: ok(true) }],
    });
    assert.equal(lookup.calls.length, 2);
  });

  it("reads nothing when no live source is configured, or for a bot or blocked login", async () => {
    const lookup = new FakePermissionLookup();
    assert.deepEqual(await readRoleFacts(lookup, SOURCES, { actor: alice, repo: REPO }), NO_FACTS);
    assert.deepEqual(
      await readRoleFacts(lookup, LIVE_SOURCES, { actor: hailBot, repo: REPO }),
      NO_FACTS,
    );
    const blocked: RoleSources = { ...LIVE_SOURCES, blocked: [mallory.id] };
    assert.deepEqual(
      await readRoleFacts(lookup, blocked, { actor: mallory, repo: REPO }),
      NO_FACTS,
    );
    assert.deepEqual(
      await readRoleFacts(lookup, LIVE_SOURCES, {
        actor: { id: "", login: "mallory" },
        repo: REPO,
      }),
      NO_FACTS,
    );
    assert.deepEqual(lookup.calls, []);
  });

  it("asks the forge about the account id, so a re-registered login reads as a stranger", async () => {
    const lookup = new FakePermissionLookup();
    lookup.setPermission(mallory.id, "admin");
    const impostor = { id: "u-780", login: mallory.login };
    const read = await readRole(lookup, LIVE_SOURCES, { actor: impostor, repo: REPO });
    assert.equal(read.resolution.role, "none");
    const renamed = { id: mallory.id, login: "mallory-renamed" };
    assert.equal(
      (await readRole(lookup, LIVE_SOURCES, { actor: renamed, repo: REPO })).resolution.role,
      "maintainer",
    );
  });

  it("does not ask about a role the account lists already grant", async () => {
    const lookup = new FakePermissionLookup();
    lookup.failTransiently();
    // Alice is a listed maintainer, and no configured source grants more than that.
    const listed = await readRole(lookup, LIVE_SOURCES, { actor: alice, repo: REPO });
    assert.deepEqual(listed.resolution, { role: "maintainer", source: "explicit", unreadable: [] });
    assert.deepEqual(lookup.calls, []);
    // Bob is a listed contributor, so both sources could still raise him.
    await readRole(lookup, LIVE_SOURCES, { actor: bob, repo: REPO });
    assert.equal(lookup.calls.length, 2);
  });

  it("asks once per account through askedOnce, and remembers a failure too", async () => {
    const lookup = new FakePermissionLookup();
    lookup.setPermission(mallory.id, "admin");
    const once = askedOnce(lookup);
    assert.equal(await once?.permissionOf(REPO, mallory), "admin");
    lookup.setPermission(mallory.id, "none");
    assert.equal(await once?.permissionOf(REPO, mallory), "admin");
    assert.equal(await once?.isTeamMember?.(REPO, "widget-maintainers", mallory), false);
    assert.equal(await once?.isTeamMember?.(REPO, "widget-maintainers", mallory), false);
    assert.equal(lookup.calls.length, 2);

    lookup.failTransiently();
    await assert.rejects(async () => once?.permissionOf(REPO, bob));
    await assert.rejects(async () => once?.permissionOf(REPO, bob));
    assert.equal(lookup.calls.length, 3);
    // The same login with another id is another account.
    lookup.failWith = null;
    assert.equal(await once?.permissionOf(REPO, { ...mallory, id: "u-780" }), "none");

    assert.equal(askedOnce(undefined), undefined);
    const noTeams = askedOnce({ permissionOf: () => Promise.resolve("read" as const) });
    assert.equal(typeof noTeams?.isTeamMember, "undefined");
  });

  it("opens no action to read access, however the levels are mapped", () => {
    const sources: RoleSources = {
      ...LIVE_SOURCES,
      forgePermission: { ...DEFAULT_FORGE_PERMISSION_ROLES, read: "operator", none: "operator" },
    };
    for (const level of ["read", "none"] as const) {
      const { role } = resolveRole(mallory, sources, { ...NO_FACTS, forgePermission: ok(level) });
      for (const action of ACTIONS) {
        assert.equal(authorize(action, role, DEFAULT_PERMISSION_MATRIX).allowed, false, action);
      }
    }
  });

  it("turns a failed read into an unreadable fact", async () => {
    const lookup = new FakePermissionLookup();
    lookup.setPermission(mallory.id, "admin");
    lookup.failTransiently();
    const { resolution } = await readRole(lookup, LIVE_SOURCES, { actor: mallory, repo: REPO });
    assert.deepEqual(resolution, {
      role: "none",
      source: "none",
      unreadable: ["forge-permission", "team"],
    });

    lookup.failWith = new RateLimited("slow down", "primary", new Date(0));
    const limited = await readRoleFacts(lookup, LIVE_SOURCES, { actor: mallory, repo: REPO });
    assert.deepEqual(limited.forgePermission, { ok: false, why: "rate-limited" });

    lookup.failWith = new HostError("forbidden", "no access");
    const forbidden = await readRoleFacts(lookup, LIVE_SOURCES, { actor: mallory, repo: REPO });
    assert.deepEqual(forbidden.forgePermission, { ok: false, why: "unreadable" });
  });

  it("reports a configured source with no lookup behind it as unreadable", async () => {
    const none = await readRole(undefined, LIVE_SOURCES, { actor: mallory, repo: REPO });
    assert.equal(none.resolution.role, "none");
    assert.deepEqual(none.resolution.unreadable, ["forge-permission", "team"]);

    const permissionOnly = {
      permissionOf: () => Promise.resolve<ForgePermission>("read"),
    };
    const partial = await readRole(permissionOnly, LIVE_SOURCES, { actor: mallory, repo: REPO });
    assert.deepEqual(partial.resolution.unreadable, ["team"]);
  });

  it("sees a role revoked between two reads", async () => {
    const lookup = new FakePermissionLookup();
    lookup.setPermission(mallory.id, "admin");
    const subject = { actor: mallory, repo: REPO };
    assert.equal((await readRole(lookup, LIVE_SOURCES, subject)).resolution.role, "maintainer");
    lookup.setPermission(mallory.id, "read");
    assert.equal((await readRole(lookup, LIVE_SOURCES, subject)).resolution.role, "none");
  });
});
