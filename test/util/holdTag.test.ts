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
      `<!-- ${tag} -->`,
      `<!--${other}-->`,
      `Text <!-- ${tag} reason="x" --> more`,
      `<!--\n${tag}\n-->`,
    ]) {
      assert.equal(lines(form, tag).length, 1, JSON.stringify(form));
    }
  });

  test(`${tag}: an example, a quote and talk about the tag do not hold`, () => {
    for (const form of [
      "",
      `\`\`\`\n${tag}\n\`\`\``,
      `~~~\n<!-- ${tag} -->\n~~~`,
      `- example:\n  \`\`\`\n  ${tag}\n  \`\`\``,
      `> ${tag}`,
      `> <!-- ${tag} -->`,
      `\`${tag}\``,
      `Write ${tag} to hold.`,
      `${tag} is the tag to use`,
      `${tag}-later`,
      `<!-- ${tag}-later -->`,
    ]) {
      assert.deepEqual(lines(form, tag), [], JSON.stringify(form));
    }
  });
}

test("a mark has its line and its reason", () => {
  const text = 'One\r\n<!-- wait reason="a b" --> <!-- wait -->\r\n\r\n- wait reason="c"';
  assert.deepEqual(holdMarks(text, "wait"), [
    { reason: "a b", line: 2 },
    { reason: "", line: 2 },
    { reason: "c", line: 4 },
  ]);
  assert.deepEqual(holdMarks(text, ""), []);
});
