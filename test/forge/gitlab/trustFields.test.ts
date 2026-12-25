import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PermissionLookup } from "../../../src/authz/types.js";
import { createGitLabApi } from "../../../src/forge/gitlab/api.js";
import { approvalSummaryOf, reviewsOf } from "../../../src/forge/gitlab/approvals.js";
import { checkRunsOf, commentOf } from "../../../src/forge/gitlab/map.js";
import { gitlabPermissionLookup } from "../../../src/forge/gitlab/permissions.js";
import { permissionOfAccessLevel } from "../../../src/forge/gitlab/permissions.js";
import { gitlabLabelProvenance, labelGrantOf } from "../../../src/forge/gitlab/provenance.js";
import { parseGitLabWebhook } from "../../../src/forge/gitlab/webhookParse.js";
import { HostError, commandAuthors, currentChecks } from "../../../src/forge/types.js";
import { MR, PROJECT, SHA_A, SHA_B, mergeRequest, note, pr, repo, user } from "./fixtures.js";
import { StubTransport, ok } from "./stubTransport.js";

const kind = (expected: string) => (err: unknown) =>
  err instanceof HostError && err.kind === expected;
const apiOver = (transport: StubTransport): ReturnType<typeof createGitLabApi> =>
  createGitLabApi({ transport, instance: "https://gitlab.example", forgeId: "gl" });
const target = { kind: "pr", ...pr } as const;
const alice = { id: "11", login: "alice" };

const labelEvent = (id: number, action: string, who: object | null, label = "bot"): object => ({
  id,
  user: who,
  created_at: `2026-01-0${String(id)}T00:00:00.000Z`,
  resource_type: "MergeRequest",
  resource_id: 9001,
  label: label === "" ? null : { id: 74, name: label },
  action,
});

describe("gitlab trust fields: accounts and comments", () => {
  it("carries the numeric user id on approvers and on reviewers who object", () => {
    const approvals = { approved: true, approved_by: [{ user: user("bob"), approved_at: "t1" }] };
    const reviewers = [{ user: user("carol"), state: "requested_changes", created_at: "t2" }];
    const summary = approvalSummaryOf(approvals, reviewers);
    assert.deepEqual(
      summary.approvers.map((record) => record.approver),
      [
        { login: "bob", id: "12" },
        { login: "carol", id: "13" },
      ],
    );
    assert.deepEqual(
      reviewsOf(approvals, reviewers).map((review) => review.author.id),
      ["12", "13"],
    );
  });

  it("leaves the edit state unknown when GitLab sends no update time", () => {
    const unedited = commentOf(note(1, { author: user("alice") }));
    assert.deepEqual(commandAuthors(unedited), [{ login: "alice", id: "11" }]);
    const edited = commentOf(note(2, { updated_at: "2026-01-02T00:05:00.000Z" }));
    assert.equal(commandAuthors(edited), null);
    const unknown = commentOf(note(3, { updated_at: undefined }));
    assert.equal(unknown.updatedAt, undefined);
    assert.equal(unknown.edited, undefined);
    assert.equal(commandAuthors(unknown), null);
  });

  it("puts the account id of the sender on webhook events", () => {
    const body = {
      object_kind: "note",
      project: { path_with_namespace: repo.slug },
      user: user("bob"),
      object_attributes: { id: 5, note: "bot:review", noteable_type: "MergeRequest" },
      merge_request: { iid: 7 },
    };
    const event = parseGitLabWebhook(
      new TextEncoder().encode(JSON.stringify(body)),
      { "x-gitlab-event": "Note Hook", "idempotency-key": "d-1" },
      { forgeId: "gl", defaultForgeId: "gl" },
    );
    assert.equal(event?.payload.authorId, "12");
  });
});

describe("gitlab trust fields: checks", () => {
  const status = (id: number, name: string, extra: object = {}): object => ({
    id,
    sha: SHA_A,
    name,
    status: "success",
    author: user("alice"),
    created_at: "2026-01-02T00:00:00Z",
    ...extra,
  });

  it("states the commit GitLab names and the account that produced the status", () => {
    const [run] = checkRunsOf([status(1, "build", { started_at: "2026-01-02T00:01:00Z" })]);
    assert.equal(run?.headSha, SHA_A);
    assert.equal(run?.sourceId, "user:11");
    assert.equal(run?.createdAt, "2026-01-02T00:00:00Z");
    assert.equal(run?.startedAt, "2026-01-02T00:01:00Z");
  });

  it("never stamps the commit that was asked about onto a status for another one", () => {
    const runs = checkRunsOf([
      status(1, "build", { sha: SHA_B }),
      status(2, "lint", { sha: null }),
    ]);
    assert.deepEqual(
      runs.map((run) => run.headSha),
      [SHA_B, undefined],
    );
    assert.deepEqual(currentChecks(runs, SHA_A), []);
  });

  it("keeps a same-named status from another account apart from the real one", () => {
    const runs = checkRunsOf([
      status(1, "build"),
      status(2, "build", { author: user("carol"), status: "failed" }),
      status(3, "build", { author: null }),
    ]);
    assert.deepEqual(
      runs.map((run) => [run.sourceId, run.conclusion]),
      [
        ["user:11", "success"],
        ["user:13", "failure"],
        [undefined, "success"],
      ],
    );
  });
});

describe("gitlab trust fields: who applied a label", () => {
  const labelled = mergeRequest({ labels: ["bot"] });

  it("names the account of the newest add event and when it happened", () => {
    const events = [
      labelEvent(1, "add", user("carol")),
      labelEvent(2, "remove", user("carol")),
      labelEvent(3, "add", user("alice")),
      labelEvent(4, "add", user("bob"), "other"),
    ];
    assert.deepEqual(labelGrantOf(labelled, events, "bot"), {
      actor: { login: "alice", id: "11" },
      at: "2026-01-03T00:00:00.000Z",
    });
  });

  it("grants nothing when the label is absent, has no event, or names nobody", () => {
    const add = [labelEvent(1, "add", user("alice"))];
    assert.equal(labelGrantOf(mergeRequest({ labels: [] }), add, "bot"), null);
    assert.equal(labelGrantOf(labelled, [], "bot"), null);
    assert.equal(labelGrantOf(labelled, [labelEvent(1, "add", user("alice"), "")], "bot"), null);
    assert.equal(labelGrantOf(labelled, [labelEvent(1, "add", null)], "bot"), null);
    const noId = [labelEvent(1, "add", { username: "alice" })];
    assert.equal(labelGrantOf(labelled, noId, "bot"), null);
  });

  it("refuses to guess when the newest event is a removal but the label is present", () => {
    const events = [labelEvent(1, "add", user("alice")), labelEvent(2, "remove", user("bob"))];
    assert.throws(() => labelGrantOf(labelled, events, "bot"), kind("transient"));
  });

  it("reads the events, then the labels, and fails when either read fails", async () => {
    const events = `${MR}/resource_label_events`;
    const transport = new StubTransport()
      .on("GET", events, ok([labelEvent(1, "add", user("alice"))]))
      .on("GET", MR, ok(labelled));
    const history = gitlabLabelProvenance(apiOver(transport));
    assert.equal((await history.labelAppliedBy(target, "bot"))?.actor.id, "11");
    assert.equal(await history.labelAddedAt(target, "bot"), "2026-01-01T00:00:00.000Z");
    assert.deepEqual(
      transport.requests.slice(0, 2).map((request) => request.path?.split("?")[0]),
      [events, MR],
    );
    transport.on("GET", events, new HostError("forbidden", "403", 403));
    await assert.rejects(history.labelAppliedBy(target, "bot"), kind("forbidden"));
    await assert.rejects(history.lastEditors(target), kind("unsupported"));
    const issue = { kind: "issue", repo, number: 3 } as const;
    await assert.rejects(history.labelAppliedBy(issue, "bot"), kind("unsupported"));
  });
});

describe("gitlab trust fields: permission lookup", () => {
  const member = (level: number, extra: object = {}): object => ({
    ...user("alice"),
    access_level: level,
    ...extra,
  });
  const memberPath = `${PROJECT}/members/all/11`;

  it("has the shape of the authorization module's PermissionLookup", () => {
    const lookup: PermissionLookup = gitlabPermissionLookup(apiOver(new StubTransport()));
    assert.equal(typeof lookup.isTeamMember, "function");
  });

  it("maps every documented access level and refuses an unknown one", () => {
    assert.deepEqual([50, 40, 30, 25, 20, 15, 10, 5, 0].map(permissionOfAccessLevel), [
      "admin",
      "maintain",
      "write",
      "triage",
      "triage",
      "read",
      "read",
      "none",
      "none",
    ]);
    assert.throws(() => permissionOfAccessLevel(45), kind("validation"));
  });

  it("reads the effective project membership by user id", async () => {
    const transport = new StubTransport().on("GET", memberPath, ok(member(40)));
    const lookup = gitlabPermissionLookup(apiOver(transport));
    assert.equal(await lookup.permissionOf(repo, alice), "maintain");
    transport.on("GET", memberPath, new HostError("not_found", "404", 404));
    assert.equal(await lookup.permissionOf(repo, alice), "none");
    transport.on("GET", memberPath, ok(member(40, { state: "blocked" })));
    assert.equal(await lookup.permissionOf(repo, alice), "none");
  });

  it("throws instead of answering for an unreadable or mismatched account", async () => {
    const transport = new StubTransport().on("GET", memberPath, ok(member(40, { id: 99 })));
    const lookup = gitlabPermissionLookup(apiOver(transport));
    await assert.rejects(lookup.permissionOf(repo, alice), kind("validation"));
    transport.on("GET", memberPath, new HostError("transient", "502", 502));
    await assert.rejects(lookup.permissionOf(repo, alice), kind("transient"));
    for (const id of ["", "alice", "11/../12", "0"]) {
      await assert.rejects(lookup.permissionOf(repo, { id, login: "alice" }), kind("validation"));
    }
  });

  it("reads group membership by user id and refuses an odd group path", async () => {
    const path = "/api/v4/groups/octo-group%2Fmaintainers/members/all/11";
    const transport = new StubTransport().on("GET", path, ok(member(10)));
    const lookup = gitlabPermissionLookup(apiOver(transport));
    assert.equal(await lookup.isTeamMember(repo, "octo-group/maintainers", alice), true);
    transport.on("GET", path, ok(member(5)));
    assert.equal(await lookup.isTeamMember(repo, "octo-group/maintainers", alice), false);
    transport.on("GET", path, new HostError("not_found", "404", 404));
    assert.equal(await lookup.isTeamMember(repo, "octo-group/maintainers", alice), false);
    await assert.rejects(lookup.isTeamMember(repo, "../admins", alice), kind("validation"));
  });
});
