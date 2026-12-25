import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isFineGrainedToken, readTokenReach } from "../../../src/forge/github/index.js";

describe("what an answer shows about a read token", () => {
  const plain = { id: 11, permissions: { admin: true, push: true, pull: true } };
  const reach = (scopes: string | undefined, json: unknown = plain, fineGrained = false) =>
    readTokenReach(
      { headers: scopes === undefined ? {} : { "x-oauth-scopes": scopes }, json },
      { fineGrained },
    );

  it("a classic token can write with any scope that is not known to read only", () => {
    const writing = ["repo", "public_repo", "read:org, repo", "workflow", "write:packages"];
    for (const scopes of [...writing, "repo:status", "gist", "admin:org", "something_new"]) {
      assert.equal(reach(scopes).kind, "writes", scopes);
    }
    for (const scopes of ["", "read:org", "read:user, user:email,read:packages"]) {
      assert.equal(reach(scopes).kind, "reads-only", scopes);
    }
  });

  it("names the scopes that can write, and repeats nothing else from the header", () => {
    const found = reach("read:org, repo, odd <b>text</b>");
    assert.deepEqual(found, { kind: "writes", because: "has scopes that can write (repo)" });
  });

  it("a token that is shown the merge settings has write access to the contents", () => {
    assert.equal(reach(undefined, { ...plain, allow_merge_commit: false }).kind, "writes");
    assert.equal(reach("", { ...plain, allow_squash_merge: true }).kind, "writes");
  });

  it("a list of scopes proves nothing for a fine-grained token, but can still speak against it", () => {
    assert.equal(reach("", plain, true).kind, "unproven");
    assert.equal(reach("read:org", plain, true).kind, "unproven");
    assert.equal(reach("repo", plain, true).kind, "writes");
    assert.ok(isFineGrainedToken("github_pat_invented\n"));
    assert.ok(!isFineGrainedToken("invented_github_pat_"));
  });

  it("a fine-grained token without them proves nothing, whatever its account may do", () => {
    assert.equal(reach(undefined).kind, "unproven");
    assert.equal(reach(undefined, { ...plain, allow_forking: true }).kind, "unproven");
    assert.equal(reach(undefined, undefined).kind, "unproven");
  });
});
