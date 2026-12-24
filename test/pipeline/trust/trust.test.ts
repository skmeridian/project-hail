import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_BODY_ITEMS,
  MAX_BODY_ITEM_CHARS,
  assessBody,
  isInstructionSource,
  isSelf,
  isTrustedAuthor,
  numberSpecLines,
  readCommands,
} from "../../../src/pipeline/trust.js";
import type {
  BodyProvenance,
  CommentProvenance,
  TrustPolicy,
} from "../../../src/pipeline/trust.js";

const policy: TrustPolicy = {
  trustedAuthors: ["alice", "Carol", "hail-bot[bot]", "deps-bot[bot]"],
  selfLogins: ["hail-bot[bot]", "hail-operator"],
};
const alice = { login: "alice" };
const bob = { login: "bob" };
const self = { login: "hail-bot[bot]", isBot: true };
const depsBot = { login: "deps-bot[bot]", isBot: true };

describe("trusted authors and instruction sources", () => {
  it("trusts allowlisted logins without regard to case", () => {
    assert.equal(isTrustedAuthor(alice, policy), true);
    assert.equal(isTrustedAuthor({ login: "ALICE" }, policy), true);
    assert.equal(isTrustedAuthor({ login: "carol" }, policy), true);
    assert.equal(isTrustedAuthor(depsBot, policy), true);
  });

  it("fails closed for unknown actors and an empty allowlist", () => {
    assert.equal(isTrustedAuthor(bob, policy), false);
    assert.equal(isTrustedAuthor(null, policy), false);
    assert.equal(isTrustedAuthor(undefined, policy), false);
    assert.equal(isTrustedAuthor({ login: "" }, policy), false);
    assert.equal(isTrustedAuthor({ login: "alice2" }, policy), false);
    assert.equal(isTrustedAuthor(alice, { trustedAuthors: [], selfLogins: [] }), false);
    assert.equal(isTrustedAuthor({ login: " " }, { trustedAuthors: [" "], selfLogins: [] }), false);
  });

  it("never treats the bot's own identities or any bot as an instruction source", () => {
    assert.equal(isInstructionSource(alice, policy), true);
    assert.equal(isSelf(self, policy), true);
    assert.equal(isInstructionSource(self, policy), false);
    assert.equal(isInstructionSource({ login: "Hail-Bot[bot]" }, policy), false);
    assert.equal(isInstructionSource(depsBot, policy), false);
    assert.equal(isInstructionSource(bob, policy), false);
    const operatorListed = { ...policy, trustedAuthors: ["hail-operator"] };
    assert.equal(isInstructionSource({ login: "hail-operator" }, operatorListed), false);
  });
});

const body = (text: string, over: Partial<BodyProvenance> = {}): BodyProvenance => ({
  body: text,
  author: alice,
  lastEditor: null,
  editHistoryKnown: true,
  ...over,
});

describe("assessBody: trust", () => {
  const text =
    "Adds a widget cache.\n\nSpec: keep the v1 response shape\nSpec:   no new dependencies  ";

  it("takes Spec lines from a body whose author is trusted and that nobody edited", () => {
    const trust = assessBody(body(text), policy);
    assert.equal(trust.trusted, true);
    assert.equal(trust.lastEditor, "alice");
    assert.deepEqual(trust.specLines, ["keep the v1 response shape", "no new dependencies"]);
  });

  it("follows the last editor, in both directions", () => {
    const voided = assessBody(body(text, { lastEditor: bob }), policy);
    assert.equal(voided.trusted, false);
    assert.equal(voided.lastEditor, "bob");
    assert.deepEqual(voided.specLines, []);
    const adopted = assessBody(body(text, { author: bob, lastEditor: alice }), policy);
    assert.equal(adopted.trusted, true);
    assert.equal(adopted.specLines.length, 2);
  });

  it("does not trust a body last written by the bot itself or by another bot", () => {
    for (const lastEditor of [self, depsBot, { login: "hail-operator" }]) {
      const trust = assessBody(body(text, { lastEditor }), policy);
      assert.equal(trust.trusted, false);
      assert.deepEqual(trust.specLines, []);
    }
    assert.equal(assessBody(body(text, { author: depsBot }), policy).trusted, false);
  });

  it("does not trust a body when the forge cannot say who edited it", () => {
    const trust = assessBody(body(text, { editHistoryKnown: false }), policy);
    assert.equal(trust.trusted, false);
    assert.equal(trust.lastEditor, null);
    assert.deepEqual(trust.specLines, []);
  });

  it("does not trust a body with no known author", () => {
    assert.equal(assessBody(body(text, { author: null }), policy).trusted, false);
  });
});

describe("assessBody: parsing", () => {
  it("reads Spec lines only from prose, with LF or CRLF endings", () => {
    const text = [
      "Spec: first",
      "  Spec: indented",
      "> Spec: quoted from someone else",
      "see Spec: mid-line",
      "spec: wrong case",
      "Spec:",
      "```",
      "Spec: inside a fence",
      "```",
      "~~~~",
      "Spec: inside another fence",
      "```",
      "Spec: still inside, the fence characters differ",
      "~~~~",
      "Spec: last",
    ];
    const expected = ["first", "indented", "last"];
    assert.deepEqual(assessBody(body(text.join("\n")), policy).specLines, expected);
    assert.deepEqual(assessBody(body(text.join("\r\n")), policy).specLines, expected);
  });

  it("bounds the number and length of Spec lines", () => {
    const many = Array.from({ length: MAX_BODY_ITEMS + 5 }, (_, i) => `Spec: rule ${String(i)}`);
    assert.equal(assessBody(body(many.join("\n")), policy).specLines.length, MAX_BODY_ITEMS);
    const long = assessBody(body(`Spec: ${"x".repeat(1000)}`), policy).specLines[0] ?? "";
    assert.equal(long.length, MAX_BODY_ITEM_CHARS);
  });

  it("honours holds from any body, trusted or not", () => {
    const text = [
      'Text <!-- bot:hold-merge reason="waiting for the design review" --> more',
      "<!-- bot:hold-merge -->",
      "<!--bot:hold-merge waiting on a release-->",
    ].join("\r\n");
    const expected = ["waiting for the design review", "", "waiting on a release"];
    assert.deepEqual(assessBody(body(text), policy).holds, expected);
    assert.deepEqual(assessBody(body(text, { lastEditor: bob }), policy).holds, expected);
    assert.deepEqual(assessBody(body(text, { editHistoryKnown: false }), policy).holds, expected);
  });

  it("does not read examples or other tags as holds", () => {
    const text = [
      "```",
      '<!-- bot:hold-merge reason="example" -->',
      "```",
      '> <!-- bot:hold-merge reason="quoted" -->',
      "<!-- bot:hold-merge-later -->",
      "bot:hold-merge without a comment",
    ].join("\n");
    assert.deepEqual(assessBody(body(text), policy).holds, []);
  });

  it("reads required evidence and ignores empty requirements", () => {
    const text =
      '<!-- bot:require-evidence "pnpm test output" -->\n<!-- bot:require-evidence -->\n<!-- bot:require-evidence "screenshot" -->';
    assert.deepEqual(assessBody(body(text, { lastEditor: bob }), policy).requiredEvidence, [
      "pnpm test output",
      "screenshot",
    ]);
  });

  it("uses configured markers", () => {
    const markers = { hold: "loop:wait", requireEvidence: "loop:prove", specPrefix: "Rule:" };
    const trust = assessBody(
      body("Rule: stay small\nSpec: ignored\n<!-- loop:wait -->\n<!-- bot:hold-merge -->"),
      policy,
      markers,
    );
    assert.deepEqual(trust.specLines, ["stay small"]);
    assert.deepEqual(trust.holds, [""]);
  });

  it("numbers Spec lines for prompts and declines", () => {
    assert.deepEqual(numberSpecLines(["a", "b"]), [
      { id: "S1", text: "a" },
      { id: "S2", text: "b" },
    ]);
  });
});

const comment = (text: string, over: Partial<CommentProvenance> = {}): CommentProvenance => ({
  body: text,
  author: alice,
  ...over,
});

function reading(input: CommentProvenance): string {
  const result = readCommands(input, policy);
  return result.kind === "commands" ? result.commands.join(",") : `none:${result.reason}`;
}

describe("readCommands", () => {
  it("reads a tag that opens a prose line of a trusted human's comment", () => {
    assert.equal(reading(comment("bot:fix")), "fix");
    assert.equal(reading(comment("Please.\r\n  bot:review now\r\n")), "review");
    assert.equal(reading(comment("bot:retry")), "retry");
    assert.equal(reading(comment("bot:review\nbot:fix the null check")), "fix,review");
  });

  it("does not read mentions, quotes, fences or longer words as commands", () => {
    for (const text of [
      "I would not use bot:fix here",
      "> bot:fix",
      "```\nbot:fix\n```",
      "bot:fixes",
      "`bot:fix`",
      "",
    ]) {
      assert.equal(reading(comment(text)), "none:no-tag");
    }
  });

  it("never reads the bot's own comments as commands, even when its login is allowlisted", () => {
    assert.equal(reading(comment("bot:fix", { author: self })), "none:self");
    assert.equal(reading(comment("bot:fix", { author: { login: "hail-operator" } })), "none:self");
  });

  it("never reads another bot's comment as a command", () => {
    assert.equal(reading(comment("bot:fix", { author: depsBot })), "none:bot");
  });

  it("ignores untrusted and unknown authors", () => {
    assert.equal(reading(comment("bot:fix", { author: bob })), "none:untrusted-author");
    assert.equal(reading(comment("bot:fix", { author: null })), "none:untrusted-author");
  });

  it("needs a trusted last editor on an edited comment", () => {
    assert.equal(reading(comment("bot:fix", { lastEditor: alice, edited: true })), "fix");
    assert.equal(reading(comment("bot:fix", { lastEditor: { login: "carol" } })), "fix");
    assert.equal(reading(comment("bot:fix", { lastEditor: bob })), "none:untrusted-editor");
    assert.equal(reading(comment("bot:fix", { lastEditor: self })), "none:untrusted-editor");
    assert.equal(reading(comment("bot:fix", { edited: true })), "none:untrusted-editor");
    assert.equal(
      reading(comment("bot:fix", { edited: true, lastEditor: null })),
      "none:untrusted-editor",
    );
    assert.equal(reading(comment("bot:fix", { edited: false, lastEditor: null })), "fix");
  });

  it("ignores hidden comments", () => {
    assert.equal(reading(comment("bot:fix", { minimized: true })), "none:minimized");
  });

  it("uses configured tags", () => {
    const tags = { fix: "loop:fix", review: "loop:review", retry: "loop:again" };
    assert.deepEqual(readCommands(comment("loop:again"), policy, tags), {
      kind: "commands",
      commands: ["retry"],
    });
    assert.equal(readCommands(comment("bot:fix"), policy, tags).kind, "none");
    const broken = { fix: "", review: "has space", retry: "loop:again" };
    assert.equal(readCommands(comment("has space\n\n"), policy, broken).kind, "none");
  });
});
