import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defangTags, mentionsTag } from "../../src/util/tags.js";

describe("mentionsTag", () => {
  it("matches a tag that opens a line", () => {
    assert.equal(mentionsTag("bot:fix", "bot:fix"), true);
    assert.equal(mentionsTag("bot:fix please", "bot:fix"), true);
    assert.equal(mentionsTag("  \tbot:fix\tnow", "bot:fix"), true);
    assert.equal(mentionsTag("hello\n\nbot:review", "bot:review"), true);
    assert.equal(mentionsTag("hello\r\nbot:review\r\nthanks", "bot:review"), true);
    assert.equal(mentionsTag("hello\rbot:review", "bot:review"), true);
  });

  it("does not match mid-line, quoted or prefixed uses", () => {
    assert.equal(mentionsTag("please bot:fix", "bot:fix"), false);
    assert.equal(mentionsTag("> bot:fix", "bot:fix"), false);
    assert.equal(mentionsTag("  >bot:fix", "bot:fix"), false);
    assert.equal(mentionsTag("bot:fixer", "bot:fix"), false);
    assert.equal(mentionsTag("bot:fix.", "bot:fix"), false);
    assert.equal(mentionsTag("`bot:fix`", "bot:fix"), false);
    assert.equal(mentionsTag("Bot:Fix", "bot:fix"), false);
    assert.equal(mentionsTag("", "bot:fix"), false);
  });

  it("never matches an empty or whitespace-bearing tag", () => {
    assert.equal(mentionsTag("anything", ""), false);
    assert.equal(mentionsTag("bot fix", "bot fix"), false);
  });

  it("ignores fenced code blocks", () => {
    assert.equal(mentionsTag("```\nbot:fix\n```", "bot:fix"), false);
    assert.equal(mentionsTag("~~~sh\r\nbot:fix\r\n~~~\r\n", "bot:fix"), false);
    assert.equal(mentionsTag("````\n```\nbot:fix\n```\nbot:fix\n````", "bot:fix"), false);
    assert.equal(mentionsTag("```\ncode\n```\nbot:fix", "bot:fix"), true);
    assert.equal(mentionsTag("```\n~~~\n```\nbot:fix", "bot:fix"), true);
  });
});

describe("defangTags", () => {
  const tags = ["bot:fix", "bot:review", "bot"];

  it("wraps a line-opening tag and keeps everything else", () => {
    assert.equal(
      defangTags("bot:fix now\r\n  bot:review\nfine bot:fix", tags),
      "`bot:fix` now\r\n  `bot:review`\nfine bot:fix",
    );
    assert.equal(defangTags("bot is here", tags), "`bot` is here");
    assert.equal(defangTags("nothing to do", tags), "nothing to do");
    assert.equal(defangTags("bot:fix", []), "bot:fix");
  });

  it("leaves no command behind", () => {
    const samples = [
      "bot:fix",
      "intro\n\tbot:review  \r\nbot\r\n> bot:fix\n```\nbot:fix\n```\nbot:fix again",
      "bot:fix\rbot:review",
    ];
    for (const sample of samples) {
      const safe = defangTags(sample, tags);
      for (const tag of tags)
        assert.equal(mentionsTag(safe, tag), false, `${tag} in ${JSON.stringify(safe)}`);
    }
  });
});
