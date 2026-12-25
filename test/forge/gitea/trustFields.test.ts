import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PermissionLookup } from "../../../src/authz/types.js";
import { toActor, toComment } from "../../../src/forge/gitea/mappers.js";
import { createPermissionLookup } from "../../../src/forge/gitea/permissions.js";
import { createLabelProvenance, labelGrantOf } from "../../../src/forge/gitea/provenance.js";
import { createGiteaReads } from "../../../src/forge/gitea/reads.js";
import { parseGiteaWebhook } from "../../../src/forge/gitea/webhookParse.js";
import { HostError, commandAuthors, currentChecks } from "../../../src/forge/types.js";
import { R, repo, stubContext } from "./stubTransport.js";

const kind = (expected: string) => (err: unknown) =>
  err instanceof HostError && err.kind === expected;
const target = { kind: "pr", repo, number: 7 } as const;
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const alice = { id: "11", login: "alice" };
const userAlice = { id: 11, login: "alice" };

describe("gitea trust fields: accounts and comments", () => {
  it("carries the numeric user id, and none when the object has none", () => {
    assert.deepEqual(toActor(userAlice, "user"), alice);
    assert.deepEqual(toActor({ id: 12, login: "ci", type: "Bot" }, "user"), {
      login: "ci",
      id: "12",
      isBot: true,
    });
    assert.equal(toActor({ login: "ghost", id: 0 }, "user").id, undefined);
    assert.equal(toActor({ login: "ghost", id: "11" }, "user").id, undefined);
  });

  it("treats a comment as unedited only when both times are present and equal", () => {
    const at = "2026-01-02T00:00:00Z";
    const comment = (extra: object): unknown => ({
      id: 1,
      user: userAlice,
      body: "bot:fix",
      ...extra,
    });
    assert.deepEqual(commandAuthors(toComment(comment({ created_at: at, updated_at: at }))), [
      alice,
    ]);
    const later = "2026-01-02T00:09:00Z";
    assert.equal(commandAuthors(toComment(comment({ created_at: at, updated_at: later }))), null);
    const unknown = toComment(comment({ created_at: at }));
    assert.equal(unknown.edited, undefined);
    assert.equal(commandAuthors(unknown), null);
  });

  it("puts the id of the same account as the login on webhook events", () => {
    const body = {
      action: "created",
      is_pull: true,
      issue: { number: 7 },
      comment: { id: 5, body: "bot:review", user: { id: 12, login: "bob" } },
      sender: { id: 99, login: "relay" },
      repository: { full_name: repo.slug },
    };
    const event = parseGiteaWebhook(
      new TextEncoder().encode(JSON.stringify(body)),
      { "x-gitea-event": "issue_comment", "x-gitea-delivery": "d-1" },
      { forgeId: repo.forgeId, defaultForgeId: repo.forgeId },
    );
    assert.equal(event?.payload.author, "bob");
    assert.equal(event?.payload.authorId, "12");
  });
});

describe("gitea trust fields: checks", () => {
  const status = (id: number, name: string, extra: object = {}): object => ({
    id,
    context: name,
    status: "success",
    created_at: "2026-01-02T00:00:00Z",
    creator: { id: 41, login: "ci" },
    ...extra,
  });
  const read = async (statuses: object[], combined: object) => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/commits/${HEAD}/statuses?page=1&limit=50`, {
      json: statuses,
      headers: { "x-total-count": String(statuses.length) },
    });
    transport.on("GET", `${R}/commits/${HEAD}/status?page=1&limit=1`, { json: combined });
    return createGiteaReads(context).checks.atCommit(repo, HEAD);
  };

  it("stamps the commit the forge resolved and the account that posted the status", async () => {
    const [run] = await read([status(1, "ci/build")], { sha: HEAD.toUpperCase() });
    assert.equal(run?.headSha, HEAD);
    assert.equal(run?.sourceId, "user:41");
    assert.equal(run?.createdAt, "2026-01-02T00:00:00Z");
  });

  it("never stamps the commit that was asked about when the forge names another or none", async () => {
    const elsewhere = await read([status(1, "ci/build")], { sha: OTHER });
    assert.equal(elsewhere[0]?.headSha, OTHER);
    assert.deepEqual(currentChecks(elsewhere, HEAD), []);
    const unnamed = await read([status(1, "ci/build")], { state: "success" });
    assert.equal(unnamed[0]?.headSha, undefined);
    assert.deepEqual(currentChecks(unnamed, HEAD), []);
  });

  it("keeps a same-named status from another account apart from the real one", async () => {
    const runs = await read(
      [
        status(1, "ci/build"),
        status(2, "ci/build", { status: "failure", creator: { id: 77, login: "mallory" } }),
        status(3, "ci/build", { creator: null }),
      ],
      { sha: HEAD },
    );
    assert.deepEqual(
      runs.map((run) => [run.sourceId, run.conclusion]),
      [
        ["user:41", "success"],
        ["user:77", "failure"],
        [undefined, "success"],
      ],
    );
  });
});

describe("gitea trust fields: who applied a label", () => {
  const entry = (
    id: number,
    body: string,
    user: unknown,
    label = "bot",
    type = "label",
  ): object => ({
    id,
    type,
    body,
    user,
    label: { id: 3, name: label },
    created_at: `2026-01-0${String(id)}T00:00:00Z`,
  });

  it("names the account of the newest entry that added the label", () => {
    const timeline = [
      entry(1, "1", { id: 13, login: "carol" }),
      entry(2, "", { id: 13, login: "carol" }),
      entry(3, "1", userAlice),
      entry(4, "1", { id: 12, login: "bob" }, "other"),
      entry(5, "1", { id: 12, login: "bob" }, "bot", "comment"),
    ];
    assert.deepEqual(labelGrantOf(timeline, ["bot"], "bot"), {
      actor: alice,
      at: "2026-01-03T00:00:00Z",
    });
  });

  it("grants nothing when the label is absent, has no entry, or names nobody", () => {
    assert.equal(labelGrantOf([entry(1, "1", userAlice)], [], "bot"), null);
    assert.equal(labelGrantOf([], ["bot"], "bot"), null);
    assert.equal(labelGrantOf([entry(1, "1", null)], ["bot"], "bot"), null);
    assert.equal(labelGrantOf([entry(1, "1", { login: "alice" })], ["bot"], "bot"), null);
  });

  it("refuses to guess when the newest entry is not an addition but the label is present", () => {
    const timeline = [entry(1, "1", userAlice), entry(2, "", { id: 12, login: "bob" })];
    assert.throws(() => labelGrantOf(timeline, ["bot"], "bot"), kind("transient"));
    assert.throws(
      () => labelGrantOf([entry(1, "added", userAlice)], ["bot"], "bot"),
      kind("transient"),
    );
  });

  it("reads the whole timeline, then the labels, and fails when a read fails", async () => {
    const { context, transport } = stubContext();
    const timeline = `${R}/issues/7/timeline?page=1&limit=50`;
    transport.on("GET", timeline, {
      json: [entry(1, "1", userAlice)],
      headers: { "x-total-count": "1" },
    });
    transport.on("GET", `${R}/issues/7/labels`, { json: [{ id: 3, name: "bot" }] });
    const history = createLabelProvenance(context);
    assert.equal((await history.labelAppliedBy(target, "bot"))?.actor.id, "11");
    assert.equal(await history.labelAddedAt(target, "bot"), "2026-01-01T00:00:00Z");
    assert.deepEqual(transport.calls().slice(0, 2), [
      `GET ${timeline}`,
      `GET ${R}/issues/7/labels`,
    ]);
    await assert.rejects(history.lastEditors(target), kind("unsupported"));
    await assert.rejects(
      history.labelAppliedBy({ ...target, kind: "issue" }, "bot"),
      kind("unsupported"),
    );
    const failing = stubContext();
    failing.transport.on("GET", timeline, { error: new HostError("forbidden", "403", 403) });
    const broken = createLabelProvenance(failing.context);
    await assert.rejects(broken.labelAppliedBy(target, "bot"), kind("forbidden"));
  });
});

describe("gitea trust fields: permission lookup", () => {
  const permission = `${R}/collaborators/alice/permission`;

  it("has the shape of the authorization module's PermissionLookup", () => {
    const lookup: PermissionLookup = createPermissionLookup(stubContext().context);
    assert.equal(typeof lookup.isTeamMember, "function");
  });

  it("maps the documented permission values", async () => {
    for (const [wire, expected] of [
      ["owner", "admin"],
      ["admin", "admin"],
      ["write", "write"],
      ["read", "read"],
      ["none", "none"],
    ] as const) {
      const { context, transport } = stubContext();
      transport.on("GET", permission, { json: { permission: wire, user: userAlice } });
      assert.equal(await createPermissionLookup(context).permissionOf(repo, alice), expected);
    }
  });

  it("refuses a login that now belongs to another account, and anything unreadable", async () => {
    const answers: object[] = [
      { permission: "admin", user: { id: 99, login: "alice" } },
      { permission: "admin" },
      { permission: "superuser", user: userAlice },
    ];
    for (const json of answers) {
      const { context, transport } = stubContext();
      transport.on("GET", permission, { json });
      const lookup = createPermissionLookup(context);
      await assert.rejects(lookup.permissionOf(repo, alice), kind("validation"));
    }
    const { context, transport } = stubContext();
    transport.on("GET", permission, { error: new HostError("not_found", "404", 404) });
    const lookup = createPermissionLookup(context);
    await assert.rejects(lookup.permissionOf(repo, alice), kind("not_found"));
    for (const bad of [
      { id: "alice", login: "alice" },
      { id: "11", login: "a/../b" },
    ]) {
      await assert.rejects(lookup.permissionOf(repo, bad), kind("validation"));
    }
  });

  it("reads team membership through the team id and confirms the account id", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", "/api/v1/orgs/octo-org/teams?page=1&limit=50", {
      json: [
        { id: 4, name: "maintainers" },
        { id: 5, name: "readers" },
      ],
      headers: { "x-total-count": "2" },
    });
    transport.on("GET", "/api/v1/teams/4/members/alice", { json: userAlice });
    transport.on("GET", "/api/v1/teams/5/members/alice", {
      error: new HostError("not_found", "404", 404),
    });
    const lookup = createPermissionLookup(context);
    assert.equal(await lookup.isTeamMember(repo, "maintainers", alice), true);
    assert.equal(await lookup.isTeamMember(repo, "readers", alice), false);
    await assert.rejects(lookup.isTeamMember(repo, "nobody", alice), kind("validation"));
    const renamed = { id: "12", login: "alice" };
    await assert.rejects(lookup.isTeamMember(repo, "maintainers", renamed), kind("validation"));
  });
});
