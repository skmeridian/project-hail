import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AdoCheckReads } from "../../../src/forge/azure-devops/checkReads.js";
import { latestStatuses, policyChecksOf } from "../../../src/forge/azure-devops/checks.js";
import { statusCheckOf } from "../../../src/forge/azure-devops/checks.js";
import { accountIdOf, actorOf, commentOf } from "../../../src/forge/azure-devops/mappers.js";
import { AdoPullRequestReads } from "../../../src/forge/azure-devops/prReads.js";
import { HostError, commandAuthors, currentChecks } from "../../../src/forge/types.js";
import { ALICE, BOB, HEAD, OTHER, PR, REPO, REPO_PATH } from "./support.js";
import { StubTransport, listBody, rejection, stubContext, wirePr } from "./support.js";

const sub = (resource: string): RegExp =>
  new RegExp(`^${REPO_PATH}/pullRequests/7/${resource}\\?`, "u");
const PR_LIST = new RegExp(`^${REPO_PATH}/pullrequests\\?`, "u");
const POLICIES = /^\/octo-org\/widgets-project\/_apis\/policy\/evaluations\?/u;
const COMMIT_STATUSES = new RegExp(`^${REPO_PATH}/commits/${HEAD}/statuses\\?`, "u");

describe("azure devops trust fields: accounts and comments", () => {
  it("carries the identity id in one spelling, whichever field is the login", () => {
    const shouting = { ...ALICE, id: ALICE.id.toUpperCase() };
    assert.equal(actorOf(shouting, "unique-name").id, ALICE.id);
    assert.equal(actorOf(shouting, "id").id, ALICE.id);
    assert.equal(accountIdOf({ displayName: "Alice", uniqueName: "alice" }), undefined);
    assert.equal(actorOf({ uniqueName: "alice" }, "unique-name").id, undefined);
  });

  const at = "2026-03-01T11:00:00Z";
  const later = "2026-03-01T11:30:00Z";
  const comment = (extra: object): Parameters<typeof commentOf>[1] => ({
    id: 1,
    author: ALICE,
    content: "bot:fix",
    publishedDate: at,
    ...extra,
  });

  it("reports the edit state from the content-update time, never from silence", () => {
    const untouched = commentOf(
      5,
      comment({ lastContentUpdatedDate: at, lastUpdatedDate: later }),
      "unique-name",
    );
    assert.equal(untouched.edited, false);
    assert.deepEqual(commandAuthors(untouched), [{ login: "alice", id: ALICE.id }]);

    const edited = commentOf(
      5,
      comment({ lastContentUpdatedDate: later, lastUpdatedDate: later }),
      "unique-name",
    );
    assert.equal(edited.edited, true);
    assert.equal(commandAuthors(edited), null);
  });

  it("leaves the edit state unknown when the service does not report it", () => {
    const timestamps = commentOf(5, comment({ lastUpdatedDate: at }), "unique-name");
    assert.equal(timestamps.edited, undefined);
    assert.deepEqual(commandAuthors(timestamps), [{ login: "alice", id: ALICE.id }]);
    const nothing = commentOf(5, comment({}), "unique-name");
    assert.equal(nothing.edited, undefined);
    assert.equal(nothing.updatedAt, undefined);
    assert.equal(commandAuthors(nothing), null);
    const unpublished = commentOf(
      5,
      comment({ publishedDate: null, lastContentUpdatedDate: at }),
      "unique-name",
    );
    assert.equal(unpublished.edited, undefined);
  });
});

describe("azure devops trust fields: checks", () => {
  const status = (name: string, extra: Record<string, unknown> = {}) => ({
    state: "succeeded",
    context: { name, genre: "ci" },
    createdBy: ALICE,
    creationDate: "2026-03-01T10:00:00Z",
    ...extra,
  });

  it("names the producer of a status and keeps producers apart", () => {
    assert.equal(statusCheckOf(status("build"), "commit-status").sourceId, `user:${ALICE.id}`);
    assert.equal(statusCheckOf(status("build", { createdBy: null }), "x").sourceId, undefined);
    assert.equal(statusCheckOf(status("build"), "x").headSha, undefined);
    assert.equal(statusCheckOf(status("build"), "x", HEAD).headSha, HEAD);
    const kept = latestStatuses([
      status("build"),
      status("build", { state: "failed", createdBy: BOB }),
      status("build", { state: "failed", creationDate: "2026-03-01T09:00:00Z" }),
    ]);
    assert.deepEqual(
      kept.map((s) => [s.createdBy?.id, s.state]),
      [
        [ALICE.id, "succeeded"],
        [BOB.id, "failed"],
      ],
    );
  });

  it("binds a policy to its configuration and to no commit", () => {
    const [check] = policyChecksOf([
      { status: "approved", configuration: { id: 12, type: { displayName: "Build" } } },
    ]);
    assert.equal(check?.sourceId, "policy:12");
    assert.equal(check?.headSha, undefined);
    assert.deepEqual(currentChecks(check === undefined ? [] : [check], HEAD), []);
  });

  const reads = (transport: StubTransport): AdoCheckReads => {
    const ctx = stubContext(transport);
    return new AdoCheckReads(ctx, new AdoPullRequestReads(ctx));
  };

  it("stamps commit statuses with the commit, and iteration statuses with the iteration's commit", async () => {
    const transport = new StubTransport()
      .on("GET", COMMIT_STATUSES, listBody([status("build")]))
      .on("GET", PR_LIST, listBody([wirePr()]))
      .on(
        "GET",
        sub("statuses"),
        listBody([
          status("scan", { iterationId: 2 }),
          status("old", { iterationId: 1 }),
          status("whole-pr"),
        ]),
      )
      .on(
        "GET",
        sub("iterations"),
        listBody([
          { id: 1, sourceRefCommit: { commitId: OTHER } },
          { id: 2, sourceRefCommit: { commitId: HEAD.toUpperCase() } },
        ]),
      )
      .on("GET", POLICIES, listBody([]));
    const checks = await reads(transport).atCommit(REPO, HEAD);
    assert.deepEqual(
      checks.map((check) => [check.name, check.headSha]),
      [
        ["ci/build", HEAD],
        ["ci/scan", HEAD],
        ["ci/whole-pr", undefined],
      ],
    );
    assert.deepEqual(
      currentChecks(checks, HEAD).map((check) => check.name),
      ["ci/build", "ci/scan"],
    );
  });

  it("never fills in the head when the newest iteration names another commit or none", async () => {
    const forIterations = async (iterations: object[]) => {
      const transport = new StubTransport()
        .on("GET", sub("statuses"), listBody([status("scan", { iterationId: 2 })]))
        .on("GET", sub("iterations"), listBody(iterations))
        .on("GET", new RegExp(`^${REPO_PATH}/pullrequests/7\\?`, "u"), { json: wirePr() })
        .on("GET", POLICIES, listBody([]));
      return (await reads(transport).forPullRequest(PR))[0]?.headSha;
    };
    assert.equal(await forIterations([{ id: 2, sourceRefCommit: { commitId: OTHER } }]), OTHER);
    assert.equal(await forIterations([{ id: 2 }]), undefined);
    assert.equal(await forIterations([{ id: 2, sourceRefCommit: { commitId: "abc" } }]), undefined);
  });

  it("refuses to read statuses for anything but a full commit id", async () => {
    const err = await rejection(reads(new StubTransport()).atCommit(REPO, "main"));
    assert.ok(err instanceof HostError);
    assert.equal(err.kind, "validation");
  });
});
