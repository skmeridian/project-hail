import assert from "node:assert/strict";
import { test } from "node:test";

import { holdMarks } from "../../src/util/holdTag.js";

/** The lines on which a hold is read. */
const lines = (text: string, tag: string): number[] => holdMarks(text, tag).map((m) => m.line);

for (const tag of ["bot:hold-merge", "wait+now(please)"]) {
  test(`${tag}: every form a person may write holds`, () => {
    const other = tag.toUpperCase();
    for (const form of [
      tag,
      other,
      `  ${tag}  `,
      `\t${tag}`,
      `- ${tag}`,
      `* ${other}`,
      `1. ${tag}`,
      `- [ ] ${tag}`,
      `- item\n    - ${tag}`,
      `Text before.\n${tag}\nText after.`,
      `Text before.\r\n${tag}\r\nText after.`,
      `${tag} reason="release freeze"`,
      `${tag} waiting for the release`,
      `${tag} - do not merge yet`,
      `${tag}.`,
      `${tag}: see comment`,
      `${tag} is the tag to use`,
      `**${tag}**`,
      `- **${other}**: wait`,
      `_${tag}_`,
      `~~${tag}~~`,
      `## ${tag}`,
      `\`${tag}\``,
      `- \`${tag}\`.`,
      `\`${tag} reason="x"\``,
      `**\`${tag}\`**`,
      `<!-- ${tag} -->`,
      `<!--${other}-->`,
      `Text <!-- ${tag} reason="x" --> more`,
      `<!--\n${tag}\n-->`,
      `<!-- ${tag}\nreason -->`,
      `<!-- todo <!-- ${tag} -->`,
    ]) {
      assert.equal(lines(form, tag).length, 1, JSON.stringify(form));
    }
  });

  test(`${tag}: an example, a quote, a longer word and talk about the tag do not hold`, () => {
    for (const form of [
      "",
      `\`\`\`\n${tag}\n\`\`\``,
      `~~~\n<!-- ${tag} -->\n~~~`,
      `- example:\n  \`\`\`\n  ${tag}\n  \`\`\``,
      `> ${tag}`,
      `> <!-- ${tag} -->`,
      `\`\`\`\n\`${tag}\`\n\`\`\``,
      `Write ${tag} to hold.`,
      `Write \`${tag}\` to hold.`,
      `\`${tag}\` is the tag to use`,
      `- \`${tag}\`: holds the merge`,
      `${tag}-later`,
      `**${tag}-later**`,
      `${tag}_later`,
      `${tag}2 wait`,
      `<!-- ${tag}-later -->`,
    ]) {
      assert.deepEqual(lines(form, tag), [], JSON.stringify(form));
    }
  });
}

test("a mark has its line and its reason", () => {
  const text =
    'One\r\n<!-- wait reason="a b" --> <!-- wait -->\r\n\r\n- wait reason="c"\n**wait**: for *Ann*\nwait-list\nwait.';
  assert.deepEqual(holdMarks(text, "wait"), [
    { reason: "a b", line: 2 },
    { reason: "", line: 2 },
    { reason: "c", line: 4 },
    { reason: "for *Ann*", line: 5 },
    { reason: "", line: 7 },
  ]);
  assert.deepEqual(holdMarks(text, ""), []);
});

test("a longer tag with the same beginning is another tag", () => {
  assert.deepEqual(lines("bot:hold-merge\nbot:hold now", "bot:hold"), [2]);
  assert.deepEqual(lines("bot:hold-merge\nbot:hold now", "bot:hold-merge"), [1]);
});

test("hostile input is read in time that grows with its length", () => {
  const tag = "bot:hold-merge";
  const n = 40_000;
  const hostile = [
    " ".repeat(n),
    "- ".repeat(n),
    "1. ".repeat(n),
    "*_~`".repeat(n),
    "[ ] ".repeat(n),
    "` `` ".repeat(n),
    "a `b`\n".repeat(n),
    "`a` <!-- --> ".repeat(n),
    "<!--".repeat(n),
    `<!-- ${tag} `.repeat(n / 10),
    `${tag}${"-".repeat(n)}later`,
    `${tag} ${"`".repeat(n)}`,
    `\`${tag}${" `".repeat(n)}x`,
    `${tag} reason=${" ".repeat(n)}`,
    `<!-- ${" ".repeat(n)}`,
  ];
  for (const line of hostile) {
    const start = process.hrtime.bigint();
    holdMarks(line, tag);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 2_000, `${JSON.stringify(line.slice(0, 20))} took ${ms.toFixed(0)} ms`);
  }
});
