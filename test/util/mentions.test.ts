import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { canMention, mentionNameProblem, mentionText } from "../../src/util/mentions.js";
import type { MentionHost } from "../../src/util/mentions.js";

const UUID = "0f0f0f0f-1111-4222-8333-444444444444";
const HOSTS: readonly MentionHost[] = ["github", "gitlab", "gitea", "bitbucket", "azure-devops"];

describe("mentions", () => {
  it("are written the way each code host documents", () => {
    assert.equal(mentionText("github", "person", "alice"), "@alice");
    assert.equal(mentionText("github", "team", "octo-org/widget-team"), "@octo-org/widget-team");
    assert.equal(mentionText("gitlab", "person", "alice.b"), "@alice.b");
    assert.equal(
      mentionText("gitlab", "team", "octo-group/tools/leads"),
      "@octo-group/tools/leads",
    );
    assert.equal(mentionText("gitea", "person", "alice"), "@alice");
    assert.equal(mentionText("gitea", "team", "octo-org/leads"), "@octo-org/leads");
    assert.equal(mentionText("bitbucket", "person", `712020:${UUID}`), `@{712020:${UUID}}`);
    assert.equal(mentionText("azure-devops", "person", UUID), `@<${UUID}>`);
  });

  it("exist for a person everywhere, and for a team where the host documents one", () => {
    assert.deepEqual(
      HOSTS.filter((host) => canMention(host, "team")),
      ["github", "gitlab", "gitea"],
    );
    assert.ok(HOSTS.every((host) => canMention(host, "person")));
    assert.equal(mentionText("bitbucket", "team", "leads"), null);
    assert.equal(mentionNameProblem("bitbucket", "team", "leads"), null);
  });

  it("never come from a name that could end the mention early or add another", () => {
    const bad = [
      "",
      "@alice",
      "a b",
      "a\nb",
      "a, @b",
      "a}@{b",
      "a>@<b",
      "a/../b c",
      "a`b",
      "/a",
      "a/",
    ];
    for (const host of HOSTS) {
      for (const target of ["person", "team"] as const) {
        for (const name of bad) {
          assert.equal(mentionText(host, target, name), null, `${host} ${target} ${name}`);
          if (canMention(host, target)) assert.ok(mentionNameProblem(host, target, name));
        }
      }
    }
  });

  it("never address everybody on GitLab", () => {
    assert.equal(mentionText("gitlab", "person", "all"), null);
    assert.equal(mentionText("gitlab", "team", "ALL"), null);
    assert.equal(mentionText("gitlab", "person", "allison"), "@allison");
  });
});
