import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { guardWrites } from "../../../src/forge/writeGuard.js";
import { HostError } from "../../../src/forge/types.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { setup } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";
import type { StubReply } from "./stubTransport.js";

const carol = { id: "3001", login: "carol" };
const PATH = `${R}/collaborators/carol/permission`;
const user = { login: "carol", id: 3001, type: "User" };

/** What the lookup makes of one answer about carol. */
function ask(reply: StubReply | Error, account = carol) {
  const { transport, host } = setup();
  transport.on("GET", /\/collaborators\//u, reply);
  return { transport, answer: host.permissionLookup.permissionOf(repo, account) };
}

describe("github permission lookup", () => {
  // [permission, role_name, what counts]
  const ANSWERS = [
    ["admin", "admin", "admin"],
    ["write", "maintain", "maintain"],
    ["write", "write", "write"],
    ["read", "triage", "triage"],
    ["read", "read", "read"],
    ["none", "none", "none"],
    // Custom roles count as the permission they are built on.
    ["write", "release-crew", "write"],
    ["read", "label-crew", "read"],
    // A name without the base that belongs to it gives nothing beyond the base.
    ["read", "maintain", "read"],
    ["read", "admin", "read"],
    ["write", "admin", "write"],
    ["none", "write", "none"],
    ["write", "constructor", "write"],
  ] as const;
  for (const [permission, role, expected] of ANSWERS) {
    it(`reads ${permission} with the role ${role} as ${expected}`, async () => {
      const { transport, answer } = ask({ json: { permission, role_name: role, user } });
      assert.equal(await answer, expected);
      assert.deepEqual(transport.calls, [`GET ${PATH}`]);
    });
  }

  it("finds the login of an account that is known by its id alone, and still compares the id", async () => {
    for (const [id, expected] of [
      [3001, "write"],
      [3002, null],
    ] as const) {
      const { transport, host } = setup();
      transport.on("GET", /\/user\/3001$/u, { json: user });
      transport.on("GET", /\/collaborators\//u, {
        json: { permission: "write", role_name: "write", user: { ...user, id } },
      });
      const answer = host.permissionLookup.permissionOf(repo, { id: "3001", login: "" });
      if (expected === null) await assert.rejects(answer, HostError);
      else assert.equal(await answer, expected);
      assert.equal(transport.calls.length, 2);
      assert.equal(transport.calls[1], `GET ${PATH}`);
    }
  });

  const UNREAD: Readonly<Record<string, StubReply | Error>> = {
    "a login that now belongs to another id": {
      json: { permission: "admin", role_name: "admin", user: { ...user, id: 3002 } },
    },
    "an answer without an account": {
      json: { permission: "admin", role_name: "admin", user: null },
    },
    "an account without an id": {
      json: { permission: "admin", role_name: "admin", user: { login: "carol" } },
    },
    "no access from an account that is not the one asked about": {
      json: { permission: "none", role_name: "none", user: { ...user, id: 3002 } },
    },
    "a permission GitHub does not document": {
      json: { permission: "owner", role_name: "admin", user },
    },
    "an answer without a role name": { json: { permission: "admin", user } },
    // GitHub answers 404 for an unknown login and for a repository the credential cannot see.
    "a 404": { status: 404, json: { message: "Not Found" } },
    "a 403": { status: 403, json: { message: "Resource not accessible by integration" } },
    "a server error": { status: 500, json: {} },
  };
  for (const [name, reply] of Object.entries(UNREAD)) {
    it(`throws on ${name}, and never answers "none"`, async () => {
      await assert.rejects(ask(reply).answer, HostError);
    });
  }

  it("asks nothing about an id or a login that cannot be GitHub's", async () => {
    const odd = [
      { id: "", login: "carol" },
      { id: "u-3001", login: "carol" },
      { id: "3001", login: "../../other" },
    ];
    for (const account of odd) {
      const { transport, answer } = ask({ json: {} }, account);
      await assert.rejects(answer, HostError);
      assert.deepEqual(transport.calls, []);
    }
  });

  it("stays available through the write guard, also where writes are off", async () => {
    const { transport, host } = setup();
    transport.on("GET", PATH, { json: { permission: "write", role_name: "maintain", user } });
    const guarded = guardWrites(host, () => "off", { log: new MemoryLogger() });
    assert.equal(await guarded.permissionLookup?.permissionOf(repo, carol), "maintain");
    // Teams need an organisation permission Hail does not ask for.
    assert.equal(typeof guarded.permissionLookup?.isTeamMember, "undefined");
  });
});
