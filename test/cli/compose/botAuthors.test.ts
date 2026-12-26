import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { authorizeCommand } from "../../../src/authz/command.js";
import { DEFAULT_PERMISSION_MATRIX } from "../../../src/authz/matrix.js";
import type { RoleFacts } from "../../../src/authz/types.js";
import {
  distrustedAccounts,
  toAuthzOptions,
  toTrustPolicy,
} from "../../../src/cli/compose/access.js";
import { parseConfig } from "../../../src/config/parse.js";
import { strictApprovals } from "../../../src/pipeline/gate/hostRules.js";
import { assessBody } from "../../../src/pipeline/trust.js";
import { minimal } from "../../config/fixtures.js";

const NO_FACTS: RoleFacts = { forgePermission: null, teams: [] };
const SHA = "a".repeat(40);
const BUILDER = { id: "9001", login: "builder-bot[bot]", isBot: false as const };

function loaded() {
  const config = parseConfig(
    minimal({
      repos: {
        "octo-org/widgets": {
          mode: "shadow",
          trust: { bot_authors: [{ id: "9001", login: "builder-bot[bot]" }] },
        },
      },
    }),
  );
  const repo = config.repos["octo-org/widgets"];
  assert.ok(repo);
  return { config, repo };
}

describe("a listed bot holds no role and its text stays quoted", () => {
  it("is on the bot list, so its approval and its hold do nothing", () => {
    const { config, repo } = loaded();
    const { sources } = toAuthzOptions(config, repo).command;
    assert.ok(sources.botIds.includes("9001"));
    assert.deepEqual(
      distrustedAccounts(config, repo).ids.filter((id) => id === "9001"),
      ["9001"],
    );
    const held = authorizeCommand({
      action: "hold",
      tag: "bot:hold",
      holdTags: ["bot:hold"],
      comment: {
        id: "c1",
        author: BUILDER,
        body: "bot:hold",
        createdAt: "2026-01-02T00:00:00Z",
        edit: { kind: "never-edited" },
      },
      authorFacts: NO_FACTS,
      editorFacts: null,
      optIn: { ok: true, value: { at: "2026-01-01T00:00:00Z" } },
      policy: { sources, matrix: DEFAULT_PERMISSION_MATRIX, edited: "ignore" },
    });
    assert.equal(held.allowed, false);
    assert.equal(held.allowed ? "" : held.reason, "bot-actor");
    const approved = strictApprovals({
      approval: {
        state: "approved",
        approvers: [
          {
            approver: BUILDER,
            state: "approved",
            commit: SHA,
            canApprove: true,
            at: "2026-01-02T00:00:00Z",
          },
        ],
      },
      pull: { headSha: SHA, author: { id: "1001", login: "alice" } },
      selfIds: ["4000"],
      bots: { ids: sources.botIds, logins: sources.botLogins ?? [] },
      lastPusher: { id: "1001", login: "alice" },
    });
    assert.equal(approved, 0);
  });

  it("does not treat the bot's Spec lines as instructions, even after a person edits the body", () => {
    const { config, repo } = loaded();
    const policy = toTrustPolicy(config, repo);
    const bot = { id: "9001", login: "builder-bot[bot]" };
    const alice = { id: "1001", login: "alice" };
    const line = "Spec: keep the API";
    assert.equal(
      policy.trustedAuthors.some((account) => account.id === "9001"),
      false,
    );
    const own = assessBody(
      { body: line, author: bot, lastEditor: bot, editHistoryKnown: true, stored: null },
      policy,
    );
    assert.deepEqual(own.specLines, []);
    const edited = assessBody(
      {
        body: `Typo.\n${line}`,
        author: bot,
        lastEditor: alice,
        editHistoryKnown: true,
        stored: null,
        revisions: [
          { body: `Typo.\n${line}`, editor: alice },
          { body: line, editor: bot },
        ],
      },
      policy,
    );
    assert.deepEqual(edited.specLines, []);
    assert.equal(edited.ignoredSpecLines?.reason, "line-not-trusted");
  });
});
