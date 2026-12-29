import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { issueCommands, judgeReplies } from "../../../src/pipeline/build/issueReply.js";
import type { AccountRole, Read } from "../../../src/pipeline/build/facts.js";
import type { ReplyComment } from "../../../src/pipeline/build/issueReply.js";

const tags = { approve: "bot:approve", answer: "bot:answer" };
const role = (accountId: string, roleName: AccountRole["role"]): Read<AccountRole> => ({
  ok: true,
  value: { accountId, role: roleName },
});
const trustedRoles = new Map([["alice", role("alice", "maintainer")]]);
const comment = (text: string, extra: Partial<ReplyComment> = {}): ReplyComment => ({
  id: "12",
  authorId: "alice",
  edited: false,
  editorId: null,
  createdAt: "2026-12-28T10:00:01.000Z",
  text,
  truncated: false,
  minimized: false,
  ...extra,
});
const input = (comments: readonly ReplyComment[], changes: Record<string, unknown> = {}) => ({
  comments: { ok: true as const, value: comments },
  roles: trustedRoles,
  hailAccountIds: ["hail"],
  question: { commentId: "10", at: "2026-12-28T10:00:00.000Z" },
  planNumber: 1,
  reason: "build-plan-approval",
  textDigestMatches: { ok: true as const, value: true },
  tags,
  ...changes,
});

describe("issueCommands", () => {
  it("reads prose command lines, answers through the next command, and accepts CRLF", () => {
    assert.deepEqual(
      issueCommands(
        "intro\r\nbot:approve 27.\r\nbot:answer please add a check\r\nsecond line\r\nbot:approve",
        tags,
      ),
      [
        { kind: "approve", plan: 27 },
        { kind: "answer", text: "please add a check\nsecond line" },
        { kind: "approve", plan: null },
      ],
    );
  });

  it("ignores command text in quotes, fences, spans and HTML comments", () => {
    const text = [
      "> bot:approve",
      "```text",
      "bot:approve",
      "```",
      "inline `bot:approve` text",
      "<!--",
      "bot:approve",
      "-->",
      "bot:approve Thanks for the work.",
      "bot:approve 100001",
      "bot:approve 2",
    ].join("\n");
    assert.deepEqual(issueCommands(text, tags), [{ kind: "approve", plan: 2 }]);
  });

  it("rejects sentence-like approvals and empty answers", () => {
    assert.deepEqual(issueCommands("bot:approve 2 please\nbot:answer \nbot:answer useful", tags), [
      { kind: "answer", text: "useful" },
    ]);
  });

  it("keeps non-commands inside an answer", () => {
    assert.deepEqual(
      issueCommands("bot:answer first line\nbot:approve 2 please\nlast line", tags),
      [{ kind: "answer", text: "first line\nbot:approve 2 please\nlast line" }],
    );
  });
});

describe("judgeReplies", () => {
  it("an older command that cannot be read does not hide a newer one", () => {
    const at = (second: number) => `2026-12-28T10:00:0${String(second)}.000Z`;
    const cut = comment("bot:approve", { id: "11", createdAt: at(1), truncated: true });
    const editorUnread = comment("bot:approve", { id: "12", createdAt: at(2), edited: true });
    const good = comment("bot:approve", { id: "13", createdAt: at(3) });
    assert.equal(judgeReplies(input([cut, editorUnread, good])).kind, "approved");
    const newest = { ...editorUnread, id: "14", createdAt: at(4) };
    assert.equal(judgeReplies(input([good, newest])).kind, "unread");
  });

  it("a minimized comment is no command, and an unread one may be", () => {
    assert.equal(judgeReplies(input([comment("bot:approve", { minimized: true })])).kind, "none");
    assert.equal(judgeReplies(input([comment("bot:approve", { minimized: null })])).kind, "unread");
  });

  it("uses the latest trusted command, with numeric ids inside the same second", () => {
    const older = comment("bot:approve", { id: "11" });
    const latest = comment("bot:answer use a small check", { id: "12" });
    const ruling = judgeReplies(input([latest, older], { reason: "build-question" }));
    assert.deepEqual(ruling, {
      kind: "answered",
      commentId: "12",
      textDigest: createHash("sha256").update("bot:answer use a small check").digest("hex"),
      accountId: "alice",
      text: "use a small check",
    });
  });

  it("fails closed for unread role or truncated command text", () => {
    assert.equal(
      judgeReplies(input([comment("bot:approve")], { roles: new Map() })).kind,
      "unread",
    );
    assert.equal(judgeReplies(input([comment("bot:approve", { truncated: true })])).kind, "unread");
  });

  it("does not wait for the author of a command that came before the question", () => {
    const old = comment("bot:approve", {
      ...{ id: "5", authorId: "unknown", createdAt: "2026-12-28T09:00:00.000Z" },
    });
    assert.deepEqual(judgeReplies(input([old])), { kind: "none" });
  });

  it("ignores Hail, strangers, pre-question comments and non-maintainer edits", () => {
    const cases = [
      comment("bot:approve", { authorId: "hail" }),
      comment("bot:approve", { authorId: "bob" }),
      comment("bot:approve", { createdAt: "2026-12-28T09:59:59.000Z" }),
      comment("bot:approve", { edited: true, editorId: "bob" }),
    ];
    const roles = new Map([...trustedRoles, ["bob", role("bob", "contributor")]]);
    assert.deepEqual(judgeReplies(input(cases, { roles })), { kind: "none" });
  });

  it("requires the current plan number and separates approval from answering", () => {
    assert.deepEqual(judgeReplies(input([comment("bot:approve")], { planNumber: 2 })), {
      kind: "say",
      code: "build-approve-number",
      commentId: "12",
    });
    assert.deepEqual(judgeReplies(input([comment("bot:approve")], { reason: "build-question" })), {
      kind: "say",
      code: "build-approve-question",
      commentId: "12",
    });
    assert.equal(
      judgeReplies(
        input([comment("bot:approve")], { textDigestMatches: { ok: true, value: false } }),
      ).kind,
      "none",
    );
    assert.equal(
      judgeReplies(input([comment("bot:approve")], { textDigestMatches: { ok: false } })).kind,
      "unread",
    );
    assert.equal(
      judgeReplies({ ...input([comment("bot:answer ok")]), question: null }).kind,
      "none",
    );
  });
});
