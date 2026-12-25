import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defangTags, mentionsTag, scanProse, wordsAfterTag } from "../../src/util/tags.js";

describe("mentionsTag", () => {
  it("matches a tag that opens a line", () => {
    assert.equal(mentionsTag("bot:fix", "bot:fix"), true);
    assert.equal(mentionsTag("bot:fix please", "bot:fix"), true);
    assert.equal(mentionsTag("   bot:fix\tnow", "bot:fix"), true);
    assert.equal(mentionsTag("hello\n\nbot:review", "bot:review"), true);
    assert.equal(mentionsTag("hello\r\nbot:review\r\nthanks", "bot:review"), true);
  });

  it("needs a line that begins for every reader, and sees the fence in one line of text", () => {
    for (const soft of ["\r", "\u2028", "\u2029"]) {
      for (const text of [
        `The title is "Widgets${soft}bot:fix`,
        `Widgets\n${soft}bot:fix`,
        `\`\`\`${soft}code\nbot:fix\n\`\`\``,
        `> quoted${soft}bot:fix`,
      ]) {
        assert.equal(mentionsTag(text, "bot:fix"), false, JSON.stringify(text));
        assert.deepEqual(wordsAfterTag(`${text} now`, "bot:fix"), []);
      }
      assert.equal(mentionsTag(`Widgets${soft}x\nbot:fix`, "bot:fix"), true);
    }
    // Only spaces and tabs may follow a closing fence.
    assert.equal(mentionsTag("~~~\ncode\n~~~\u2028\nbot:fix\n~~~", "bot:fix"), false);
    // For the outside it is taken out of action all the same.
    assert.equal(defangTags("a\rbot:fix", ["bot:fix"]), "a\r`bot:fix`");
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

describe("mentionsTag on text that does not render as prose", () => {
  const no = (body: string): void => {
    assert.equal(mentionsTag(body, "bot:fix"), false, JSON.stringify(body));
  };
  const yes = (body: string): void => {
    assert.equal(mentionsTag(body, "bot:fix"), true, JSON.stringify(body));
  };

  it("does not let a four-space-indented fence close a code block", () => {
    no("```\n    ```\nbot:fix\n```");
    no("```\n\t```\nbot:fix");
    no("~~~\n    ~~~\nbot:fix\n~~~\n");
    // Up to three columns is still a closing fence.
    yes("```\n   ```\nbot:fix");
  });

  it("requires the closing fence to match the opener", () => {
    no("````\n```\nbot:fix\n````");
    no("```\n~~~\nbot:fix\n```");
    no("~~~\n```\nbot:fix\n~~~");
    no("```\n``` js\nbot:fix\n```");
    no("~~~~~\n~~~\nbot:fix\n~~~~\nbot:fix\n~~~~~");
    yes("```\ncode\n`````\nbot:fix");
    yes("~~~ text ``` more\ncode\n~~~\nbot:fix");
  });

  it("treats everything after an unclosed fence as code", () => {
    no("```\nbot:fix\n\nbot:fix\n> x\nbot:fix");
    no("intro\n\n~~~\nbot:fix");
    no("  ```\nbot:fix\n\n\nbot:fix");
  });

  it("does not open a fence from inline code or from an indented line", () => {
    yes("```not a fence```\nbot:fix");
    yes("``` a `b`\nbot:fix");
    yes("text\n\n    ```\nbot:fix");
  });

  it("never reads an indented line as a command", () => {
    no("    bot:fix");
    no("\tbot:fix");
    no("  \tbot:fix");
    no("intro\n\n     bot:fix now");
    yes("   bot:fix");
  });

  it("handles fences inside list items", () => {
    no("- ```\n  bot:fix\n  ```");
    no("1. step\n\n   ```\n   bot:fix\n   ```");
    no("- a\n\n    ```\n  bot:fix\n    ```");
    // A line left of the item's content ends the item and its fence.
    yes("- ```\n  code\nbot:fix");
  });

  it("ignores inline code, also when the span began on an earlier line", () => {
    no("`bot:fix`");
    no("run `this\nbot:fix now` please");
    no("``a ` b\nbot:fix ` c``");
    yes("a lone ` tick\nbot:fix");
    yes("`one` span\nbot:fix");
    yes("open ` tick\n\nbot:fix ` closes nothing across a blank line");
  });

  it("ignores quotes and the lines that continue a quoted paragraph", () => {
    no("> bot:fix");
    no("   > bot:fix");
    no("> > bot:fix");
    no("> someone said\nbot:fix");
    no("> ```\n> bot:fix\n> ```");
    yes("> someone said\n\nbot:fix");
    yes("> ```\n> code\n> ```\nbot:fix");
  });

  it("ignores HTML comments", () => {
    no("<!--\nbot:fix\n-->");
    no("<!-- bot:fix -->");
    no("text <!-- note\nbot:fix\nstill hidden --> shown");
    no("<!--\nbot:fix");
    yes("<!-- hidden -->\nbot:fix");
    yes("<!--\nhidden\n-->\nbot:fix");
    yes("`<!--` is how a comment opens\nbot:fix");
  });

  it("gives the same answers for CRLF text, and never a command for CR text", () => {
    const bodies: [string, boolean][] = [
      ["```\n    ```\nbot:fix\n```", false],
      ["> quoted\nbot:fix", false],
      ["<!--\nbot:fix\n-->", false],
      ["run `this\nbot:fix now` please", false],
      ["- ```\n  bot:fix\n  ```", false],
      ["```\ncode\n```\nbot:fix", true],
      ["<!--\nhidden\n-->\nbot:fix", true],
    ];
    for (const [body, expected] of bodies) {
      for (const eol of ["\r\n", "\r"]) {
        const text = body.replaceAll("\n", eol);
        const command = expected && eol === "\r\n";
        assert.equal(mentionsTag(text, "bot:fix"), command, JSON.stringify(text));
      }
    }
  });

  it("never matches a tag that holds a backtick", () => {
    assert.equal(mentionsTag("bot`fix", "bot`fix"), false);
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
      "a ` b\nbot:fix\nc ` d\nbot:fix e ` f",
      "x ` y\nbot:fix\nbot:review ` z\nbot",
      "```\n    ```\nbot:fix\n```\nbot:fix",
      "<!-- a -->\nbot:fix\n> q\n\nbot:review",
    ];
    for (const sample of samples) {
      const safe = defangTags(sample, tags);
      for (const tag of tags)
        assert.equal(mentionsTag(safe, tag), false, `${tag} in ${JSON.stringify(safe)}`);
    }
  });
});

describe("scanProse", () => {
  it("names why each line is not prose", () => {
    const text = [
      "prose",
      "> quoted",
      "",
      "    indented",
      "",
      "```",
      "fenced",
      "```",
      "a `span",
      "inside` done",
      "<!-- open",
      "hidden -->",
    ].join("\r\n");
    assert.deepEqual(
      scanProse(text).map((line) => line.reason),
      [
        null,
        "quote",
        null,
        "indent",
        null,
        "fence",
        "fence",
        "fence",
        null,
        "code-span",
        null,
        "comment",
      ],
    );
    assert.equal(
      scanProse(text)
        .map((line) => line.text + line.eol)
        .join(""),
      text,
    );
  });
});

describe("wordsAfterTag", () => {
  it("reads the word after each tag that is a command, and no other", () => {
    const body = [
      "bot:approve 1a2b3c4 because it is right",
      "> bot:approve quoted",
      "",
      "  bot:approve\tsecond",
      "bot:approve",
      "bot:approved third",
      "see bot:approve fourth",
      "```",
      "bot:approve fenced",
      "```",
    ].join("\r\n");
    assert.deepEqual(wordsAfterTag(body, "bot:approve"), ["1a2b3c4", "second"]);
    assert.deepEqual(wordsAfterTag(body, ""), []);
  });
});
