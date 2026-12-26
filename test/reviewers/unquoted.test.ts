import assert from "node:assert/strict";
import { it } from "node:test";

import { ownLines } from "../../src/reviewers/shared.js";

const WORDS = "No issues found";
const speaks = (text: string): boolean => ownLines(text).some((line) => line.includes(WORDS));

it("takes quoted lines and code out, also behind list marks", () => {
  for (const text of [
    `> ${WORDS}`,
    `  > ${WORDS}`,
    `- > ${WORDS}`,
    `* 1. > ${WORDS}`,
    `- [ ] > ${WORDS}`,
    `> A title\n${WORDS}`,
    `- > A title\n${WORDS}`,
    `> A title\n\n${WORDS}`,
    `\`\`\`text\n${WORDS}\n\`\`\``,
    `- \`\`\`\n  ${WORDS}\n  \`\`\``,
    `2) ~~~~\n~~~\n${WORDS}\n~~~~`,
    `Code:\n\n    ${WORDS}`,
    `\t${WORDS}`,
    `<BLOCKQUOTE cite="x">${WORDS}</BLOCKQUOTE>`,
    `<pre><code>\n${WORDS}\n</code></pre>`,
    `<details><summary>Diff</summary>\n\n${WORDS}\n</details>`,
    `> A title\n<details>\n\n${WORDS}\n</details>`,
  ]) {
    assert.equal(speaks(text), false, text);
  }
});

it("keeps the reviewer's own words before the first quote or block", () => {
  for (const text of [
    WORDS,
    `- ${WORDS}`,
    `**${WORDS}**`,
    `- a\n    - b\n\n${WORDS}`,
    `${WORDS}\n\n> A title`,
    `<preview>\n${WORDS}`,
    `${WORDS}\n\`\`\`ts\nconst widget = 1;\n\`\`\``,
    `${WORDS}\n\n<details>\nAbout this service\n</details>`,
    `${WORDS} <details>About</details>`,
  ]) {
    assert.equal(speaks(text), true, text);
  }
});

it("quoted text cannot end the block it stands in, whatever it closes or opens", () => {
  const tags = ["blockquote", "pre", "details"];
  for (const outer of tags) {
    const quote = (text: string): string => `<${outer}>\n${text}\n</${outer}>`;
    assert.equal(speaks(`<${outer}>\n${WORDS}`), false, `${outer}, never closed`);
    for (const inner of tags) {
      // The same tag is the matching end; with a new opening tag every mark is in balance.
      assert.equal(speaks(quote(`a</${inner}>\n${WORDS}`)), false, `</${inner}> in ${outer}`);
      assert.equal(speaks(quote(`a</${inner}>\n${WORDS}\n<${inner}>`)), false, "in balance");
    }
  }
  const fence = "```";
  assert.equal(speaks(`${fence}\na\n${fence}\n${WORDS}\n${fence}\n${fence}`), false, "a fence");
  assert.equal(speaks(`</pre>\n${WORDS}`), false, "an end without a beginning");
});

it("a character that only some take for a line end begins no line of the reviewer's", () => {
  for (const soft of ["\r", "\u2028", "\u2029"]) {
    const name = JSON.stringify(soft);
    const begins = (text: string): boolean =>
      ownLines(text).some((line) => line.startsWith("Reviewed"));
    assert.equal(begins(`I read "A title${soft}Reviewed it".`), false, name);
    assert.equal(begins(`A title${soft}\nReviewed it`), true, `${name}, then a line`);
    // A quote is one, whether it begins after such a character or holds it.
    for (const text of [
      `> A title${soft}${WORDS}`,
      `\`\`\`${soft}${WORDS}${soft}\`\`\``,
      `Look:${soft}> A title\n${WORDS}`,
      `Look:${soft}\`\`\`\n${WORDS}`,
      `> A title${soft}\n${WORDS}`,
      // Indented code, too, after a blank line that is made of such a character.
      `${soft}    ${WORDS}`,
      `Code:${soft}${soft}\t${WORDS}`,
    ]) {
      assert.equal(speaks(text), false, JSON.stringify(text));
    }
    assert.equal(speaks(`Code:${soft}    x = 1\n${WORDS}`), true, `${name}, and prose after code`);
  }
});
