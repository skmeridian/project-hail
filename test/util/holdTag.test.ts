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

/** Milliseconds of processor time that `times` readings of `text` take. Other programs do not count. */
function elapsed(text: string, tag: string, times: number): number {
  const before = process.cpuUsage();
  for (let i = 0; i < times; i += 1) holdMarks(text, tag);
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1_000;
}

/**
 * How many times longer `make(4 * n)` takes than `make(n)`. The short text is read again and
 * again until that takes 100 ms: Windows counts processor time in steps of about 16 ms.
 */
function growth(make: (n: number) => string, n: number, tag: string): number {
  const short = make(n);
  let times = 1;
  let once = elapsed(short, tag, times);
  while (once < 100) {
    times = Math.ceil(times * Math.min(10, Math.max(2, 120 / Math.max(once, 0.001))));
    once = elapsed(short, tag, times);
  }
  return elapsed(make(4 * n), tag, times) / once;
}

test("hostile input is read in time that grows with its length, not with its square", () => {
  const tag = "bot:hold-merge";
  const n = 5_000;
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
  for (const [what, make] of Object.entries(hostile)) {
    // Linear work takes 4 times as long, quadratic work 16 times. Three tries, for a stray pause.
    const tries: number[] = [];
    while (tries.length < 3 && !tries.some((ratio) => ratio < 9)) tries.push(growth(make, n, tag));
    const best = Math.min(...tries);
    assert.ok(best < 9, `${what}: 4 times the text took ${best.toFixed(1)} times as long`);
  }
});
