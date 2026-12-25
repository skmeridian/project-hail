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
      `\`${tag}\` until Friday`,
      `- \`${tag}\`: holds the merge`,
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
      `${tag}-later`,
      `**${tag}-later**`,
      `\`${tag}-later\``,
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

/**
 * Milliseconds of processor time that one reading of `text` takes. It is read again and again until
 * 100 ms are used: Windows counts processor time in steps of about 16 ms. Other programs do not count.
 */
function costOfOneRead(text: string, tag: string): number {
  const before = process.cpuUsage();
  let reads = 0;
  let used = 0;
  while (used < 100) {
    holdMarks(text, tag);
    reads += 1;
    const { user, system } = process.cpuUsage(before);
    used = (user + system) / 1_000;
  }
  return used / reads;
}

test("hostile input is read in time that grows with its length, not with its square", () => {
  const tag = "bot:hold-merge";
  const hostile: Readonly<Record<string, (n: number) => string>> = {
    spaces: (n) => " ".repeat(n),
    "list markers": (n) => "- ".repeat(n),
    numbers: (n) => "1. ".repeat(n),
    "all emphasis": (n) => "*_~`".repeat(n),
    "task boxes": (n) => "[ ] ".repeat(n),
    "uneven backticks": (n) => "` `` ".repeat(n),
    "code on every line": (n) => "a `b`\n".repeat(n),
    "code and comments": (n) => "`a` <!-- --> ".repeat(n),
    "open comments": (n) => "<!--".repeat(n),
    "open markers": (n) => `<!-- ${tag} `.repeat(n),
    "a long word": (n) => `${tag}${"-".repeat(n)}later`,
    "tag, then backticks": (n) => `\`${tag}${" `".repeat(n)}x`,
    "a reason of spaces": (n) => `${tag} reason=${" ".repeat(n)}`,
    "a marker of spaces": (n) => `<!-- ${" ".repeat(n)}`,
  };
  // Linear work takes 64 times as long for 64 times the text, quadratic work 4096 times. The span is
  // that wide because the engine has steps of its own on the way (compilation, memory): up to 205 was
  // measured for linear work, and 1100 and more for the quadratic scanner of before.
  const n = 1_000;
  const limit = 500;
  const growth = (make: (n: number) => string): number =>
    costOfOneRead(make(64 * n), tag) / costOfOneRead(make(n), tag);
  const slow: string[] = [];
  for (const [what, make] of Object.entries(hostile)) {
    // A busy machine can spoil one measurement (509 was seen in CI), but quadratic work is slow every time.
    let ratio = growth(make);
    for (let again = 0; again < 2 && ratio >= limit; again += 1) {
      ratio = Math.min(ratio, growth(make));
    }
    if (ratio >= limit)
      slow.push(`${what}: 64 times the text took ${ratio.toFixed(0)} times as long`);
  }
  assert.deepEqual(slow, []);
});
