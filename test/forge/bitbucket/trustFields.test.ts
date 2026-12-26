import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PermissionLookup } from "../../../src/authz/types.js";
import { resolveBitbucketOptions } from "../../../src/forge/bitbucket/config.js";
import { createBitbucketCodeHost } from "../../../src/forge/bitbucket/index.js";
import { createBitbucketWebhookSource } from "../../../src/forge/bitbucket/index.js";
import type { BitbucketCodeHost } from "../../../src/forge/bitbucket/index.js";
import { accountIdOf, statusCommitOf, toActor } from "../../../src/forge/bitbucket/wire.js";
import { toCheckRun, toComment } from "../../../src/forge/bitbucket/wire.js";
import { HostError, commandAuthors, currentChecks, isHostError } from "../../../src/forge/types.js";
import { ALICE, BASE, BOB, BOT, HEAD, HEAD_SHORT, MERGE, PR, REPO } from "./fixtures.js";
import { account, comment, commit, page, pullRequest, repository } from "./fixtures.js";
import { API, StubTransport } from "./stubTransport.js";

const rejectsWith = (kind: HostError["kind"]) => (err: unknown) => isHostError(err, kind);
const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

function host(transport: StubTransport): BitbucketCodeHost {
  transport.on(`GET ${BASE}/commit/${HEAD_SHORT}`, commit());
  return createBitbucketCodeHost({
    transport,
    options: { forgeId: "bb", defaultForgeId: "main", botUuid: BOT },
    credentials: { bot: { type: "access-token", token: "invented-bot-value" } },
  });
}

describe("bitbucket trust fields: accounts and comments", () => {
  it("gives every account its UUID as a canonical id", async () => {
    assert.deepEqual(toActor(account(ALICE.toUpperCase()), "user"), {
      login: ALICE.toUpperCase(),
      id: ALICE_ID,
      isBot: false,
    });
    assert.equal(accountIdOf(ALICE_ID), ALICE_ID);
    const transport = new StubTransport().on(`GET ${BASE}/pullrequests/7`, pullRequest());
    const adapter = host(transport);
    const pull = await adapter.prs.get(PR);
    assert.equal(pull.author.id, ALICE_ID);
    assert.equal(pull.requestedReviewers[0]?.id, "99999999-9999-4999-8999-999999999999");
    assert.equal((await adapter.identity.whoami()).id, "99999999-9999-4999-8999-999999999999");
  });

  it("never makes an id out of something that is not a UUID", () => {
    assert.equal(accountIdOf(null), undefined);
    assert.equal(accountIdOf("alice"), undefined);
    assert.equal(accountIdOf("{repo-uuid}"), undefined);
    const onlyAccountId = toActor({ type: "user", account_id: "557058:invented" }, "user");
    assert.deepEqual(onlyAccountId, { login: "557058:invented", isBot: false });
  });

  it("treats a comment as unedited only when both times are present and equal", () => {
    const fresh = toComment(comment(1));
    assert.deepEqual(commandAuthors(fresh), [{ login: ALICE, id: ALICE_ID, isBot: false }]);
    const edited = toComment(comment(1, { updated_on: "2026-02-01T00:00:00.000000+00:00" }));
    assert.equal(commandAuthors(edited), null);
    const unknown = toComment(comment(1, { updated_on: null }));
    assert.equal(unknown.edited, undefined);
    assert.equal(commandAuthors(unknown), null);
  });

  it("puts the account id of the actor on webhook events", () => {
    const hooks = createBitbucketWebhookSource(
      resolveBitbucketOptions({ forgeId: "bb", defaultForgeId: "main", webhookSecret: "invented" }),
    );
    const body = { actor: account(BOB), repository: repository(), pullrequest: pullRequest() };
    const event = hooks.parse(new TextEncoder().encode(JSON.stringify(body)), {
      "x-event-key": "pullrequest:updated",
      "x-request-uuid": "req-1",
    });
    assert.equal(event?.payload.author, BOB);
    assert.equal(event?.payload.authorId, BOB_ID);
  });
});

describe("bitbucket trust fields: checks", () => {
  const status = (key: string, commitHref: string | null): Record<string, unknown> => ({
    type: "build",
    key,
    state: "SUCCESSFUL",
    created_on: "2026-01-01T00:00:00+00:00",
    updated_on: "2026-01-02T00:00:00+00:00",
    links: commitHref === null ? {} : { commit: { href: commitHref } },
  });
  const hrefOf = (sha: string): string => `${API}${BASE}/commit/${sha}`;

  it("states the commit the status links to, and nothing when it links to none", () => {
    assert.equal(statusCommitOf(status("build", hrefOf(HEAD.toUpperCase()))), HEAD);
    assert.equal(statusCommitOf(status("build", `${hrefOf(HEAD)}?x=1`)), HEAD);
    assert.equal(statusCommitOf(status("build", hrefOf("ab".repeat(32)))), "ab".repeat(32));
    assert.equal(statusCommitOf(status("build", null)), undefined);
    assert.equal(statusCommitOf(status("build", hrefOf(HEAD_SHORT))), undefined);
    assert.equal(statusCommitOf(status("build", `${hrefOf(HEAD)}/statuses`)), undefined);
  });

  it("never stamps the commit that was asked about onto a status for another one", async () => {
    const transport = new StubTransport().on(
      `GET ${BASE}/commit/${HEAD}/statuses?pagelen=50`,
      page([status("build", hrefOf(HEAD)), status("lint", hrefOf(MERGE)), status("odd", null)]),
    );
    const checks = await host(transport).checks.atCommit(REPO, HEAD);
    assert.deepEqual(
      checks.map((check) => [check.name, check.headSha]),
      [
        ["build", HEAD],
        ["lint", MERGE],
        ["odd", undefined],
      ],
    );
    assert.deepEqual(
      currentChecks(checks, HEAD).map((check) => check.name),
      ["build"],
    );
    assert.equal(checks[0]?.createdAt, "2026-01-01T00:00:00+00:00");
  });

  it("invents no producer identity, because the API names none", () => {
    assert.equal(toCheckRun(status("build", hrefOf(HEAD))).sourceId, undefined);
  });
});

describe("bitbucket trust fields: permission lookup", () => {
  const route = "GET /workspaces/octo-org/permissions/repositories/widgets?pagelen=100";
  const entry = (uuid: string, permission: string): Record<string, unknown> => ({
    type: "repository_permission",
    user: { type: "user", uuid, display_name: "Someone" },
    permission,
  });
  const alice = { id: ALICE_ID, login: ALICE };

  it("has the shape of the authorization module's PermissionLookup, without teams", () => {
    const lookup: PermissionLookup = host(new StubTransport()).permissionLookup;
    assert.equal("isTeamMember" in lookup, false);
    assert.equal("labels" in host(new StubTransport()), false);
    assert.equal(host(new StubTransport()).editHistory, undefined);
  });

  it("reads the effective permission of the account by UUID, across pages", async () => {
    const next = `${API}/workspaces/octo-org/permissions/repositories/widgets?page=2`;
    const transport = new StubTransport()
      .on(route, page([entry(BOB, "admin")], next))
      .on(`GET ${next.slice(API.length)}`, page([entry(ALICE.toUpperCase(), "write")]));
    const lookup = host(transport).permissionLookup;
    assert.equal(await lookup.permissionOf(REPO, alice), "write");
    assert.equal(await lookup.permissionOf(REPO, { id: BOB_ID, login: BOB }), "admin");
    const stranger = { id: "33333333-3333-4333-8333-333333333333", login: "x" };
    assert.equal(await lookup.permissionOf(REPO, stranger), "none");
  });

  it("throws instead of answering from an unreadable or ambiguous list", async () => {
    const answers: [Record<string, unknown>[], HostError["kind"]][] = [
      [[entry(ALICE, "owner")], "validation"],
      [[entry(ALICE, "read"), entry(ALICE, "admin")], "validation"],
      [[{ type: "repository_permission", permission: "admin" }], "validation"],
    ];
    for (const [values, kind] of answers) {
      const lookup = host(new StubTransport().on(route, page(values))).permissionLookup;
      await assert.rejects(lookup.permissionOf(REPO, alice), rejectsWith(kind));
    }
    const denied = new StubTransport().on(route, new HostError("forbidden", "HTTP 403", 403));
    await assert.rejects(
      host(denied).permissionLookup.permissionOf(REPO, alice),
      rejectsWith("forbidden"),
    );
    const lookup = host(new StubTransport()).permissionLookup;
    for (const id of ["", ALICE, "alice", "ABCDEF00-1111-4111-8111-111111111111"]) {
      await assert.rejects(
        lookup.permissionOf(REPO, { id, login: ALICE }),
        rejectsWith("validation"),
      );
    }
    const elsewhere = { forgeId: "other", slug: REPO.slug };
    await assert.rejects(lookup.permissionOf(elsewhere, alice), rejectsWith("validation"));
  });
});
