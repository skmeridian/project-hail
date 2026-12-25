import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isClassicToken, readTokenReach } from "../../../src/forge/github/index.js";

describe("what an answer shows about a read token", () => {
  const plain = { id: 11, permissions: { admin: true, push: true, pull: true } };
  const reach = (scopes: string | undefined, json: unknown = plain, classic = true) =>
    readTokenReach(
      { headers: scopes === undefined ? {} : { "x-oauth-scopes": scopes }, json },
      { classic },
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

  it("decides by the kind of the token first: only a classic one is proven by its scopes", () => {
    // Built from parts, so that nothing here has the shape of a real token.
    const token = (...prefix: string[]) => [...prefix, "invented"].join("_");
    const kinds: readonly (readonly [string, boolean])[] = [
      [token("ghp"), true],
      [token("github", "pat"), false],
      [token("ghs"), false],
      [token("ghu"), false],
      [token("gho"), false],
      [token("other"), false],
      ["", false],
    ];
    const headers = [undefined, "", "read:org", "repo"];
    for (const [text, classic] of kinds) {
      assert.equal(isClassicToken(text), classic, text);
      assert.deepEqual(
        headers.map((scopes) => reach(scopes, plain, isClassicToken(text)).kind),
        classic
          ? ["unproven", "reads-only", "reads-only", "writes"]
          : ["unproven", "unproven", "unproven", "writes"],
        text,
      );
    }
    assert.ok(isClassicToken(`${token("ghp")}\n`), "a file may end in a line break");
  });

  it("a fine-grained token without them proves nothing, whatever its account may do", () => {
    assert.equal(reach(undefined).kind, "unproven");
    assert.equal(reach(undefined, { ...plain, allow_forking: true }).kind, "unproven");
    assert.equal(reach(undefined, undefined).kind, "unproven");
  });
});
