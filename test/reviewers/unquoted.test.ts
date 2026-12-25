import assert from "node:assert/strict";
import { it } from "node:test";

import { unquoted } from "../../src/reviewers/shared.js";

const WORDS = "No issues found";
const speaks = (text: string): boolean => unquoted(text).includes(WORDS);

it("takes quoted lines out, also behind list marks", () => {
  for (const text of [
    `> ${WORDS}`,
    `  > ${WORDS}`,
    `- > ${WORDS}`,
    `* 1. > ${WORDS}`,
    `- [ ] > ${WORDS}`,
    `\`\`\`text\n${WORDS}\n\`\`\``,
    `- \`\`\`\n  ${WORDS}\n  \`\`\``,
    `2) ~~~~\n~~~\n${WORDS}\n~~~~`,
    `<blockquote>${WORDS}</blockquote>`,
    `<BLOCKQUOTE cite="x">\n<blockquote>a</blockquote>\n${WORDS}\n</BLOCKQUOTE>`,
    `<pre><code>\n${WORDS}\n</code></pre>`,
    `<pre>\n${WORDS}`,
    `Code:\n\n    ${WORDS}`,
    `\t${WORDS}`,
    `<details><summary>Diff</summary>\n\n${WORDS}\n</details>`,
  ]) {
    assert.equal(speaks(text), false, text);
  }
});

it("keeps the reviewer's own words, also after a quote has ended", () => {
  for (const text of [
    WORDS,
    `- ${WORDS}`,
    `**${WORDS}**`,
    `\`\`\`ts\nconst widget = 1;\n\`\`\`\n${WORDS}`,
    `- \`\`\`\n  code\n  \`\`\`\n${WORDS}`,
    `<blockquote>a</blockquote>\n${WORDS}`,
    `</pre>\n${WORDS}`,
    `<preview>\n${WORDS}`,
  ]) {
    assert.equal(speaks(text), true, text);
  }
});

it("nothing inside one kind of quote ends another", () => {
  const words = `</pre>\n${WORDS}`;
  assert.equal(speaks(`> <pre>\n\`\`\`\n${words}\n\`\`\``), false);
  assert.equal(speaks(`<pre>\n\`\`\`\n${words}\n\`\`\``), false);
  assert.equal(speaks(`<pre>\n\`\`\`\n\`\`\`\n${WORDS}\n</pre>`), false);
});
