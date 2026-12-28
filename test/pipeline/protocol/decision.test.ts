import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatResultBlock,
  parseDecision,
  judgeDecision,
} from "../../../src/pipeline/protocol/index.js";
import {
  MAX_ITEMS,
  MAX_LINE_CHARS,
  MAX_TEXT_CHARS,
} from "../../../src/pipeline/protocol/schemas.js";
import type {
  DecisionAnswer,
  DecisionFile,
  DecisionParse,
  DecisionPassage,
  DecisionWhy,
} from "../../../src/pipeline/types.js";

const NONCE = "n1-0123456789abcdef";
const PASSAGE = "This file is generated from outside the repository.";
const SOURCE = "docs/origin.md";
const REASON = "The file is generated; the source outside has to change.";

function passage(
  ground: DecisionPassage["for"],
  quote: string = PASSAGE,
  source: string = SOURCE,
): DecisionPassage {
  return { for: ground, source, quote };
}

function answer(over: Partial<DecisionAnswer> = {}): DecisionAnswer {
  return {
    id: "F1",
    remedy: "Change the source that generates the file.",
    elsewhere: false,
    person: false,
    rule: false,
    wrong: false,
    evidence: [passage("rule"), passage("elsewhere"), passage("person")],
    reason: REASON,
    ...over,
  };
}

function file(over: Partial<DecisionFile> = {}): DecisionFile {
  return { path: SOURCE, head: PASSAGE, base: PASSAGE, newHere: false, changedHere: true, ...over };
}

function item(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    remedy: "Change the source that generates the file.",
    elsewhere: false,
    person: false,
    rule: false,
    wrong: false,
    evidence: [],
    reason: "",
    ...over,
  };
}

function parsed(value: unknown, ids: readonly string[] = ["F1", "F2"]): DecisionParse {
  return parseDecision(formatResultBlock(value, NONCE), { nonce: NONCE, findingIds: ids });
}

function decisionOf(result: DecisionParse, id: string) {
  const row = result.findings.find((finding) => finding.id === id);
  assert.ok(row, id);
  return row.decision;
}

describe("parseDecision", () => {
  it("parses one finding, trims, drops unknown keys and keeps the asked order", () => {
    const result = parsed(
      { findings: [item(" F2 ", { note: "ignore me" }), item("F1")], extra: true },
      ["F2", "F1"],
    );
    assert.deepEqual(
      result.findings.map((row) => row.id),
      ["F2", "F1"],
    );
    const first = decisionOf(result, "F2");
    assert.equal(first.kind, "answer");
    if (first.kind === "answer") {
      assert.equal(first.answer.id, "F2");
      assert.deepEqual(first.answer.evidence, []);
    }
    assert.equal(decisionOf(result, "F1").kind, "answer");
  });

  it("drops an unknown id and marks the one that was not answered absent", () => {
    const result = parsed({ findings: [item("F9"), item("F1")] });
    assert.equal(decisionOf(result, "F1").kind, "answer");
    assert.deepEqual(decisionOf(result, "F2"), { kind: "none", why: "absent" });
  });

  it("makes a duplicate id no decision, and leaves the other finding", () => {
    const result = parsed({ findings: [item("F1"), item("F1", { elsewhere: "yes" }), item("F2")] });
    assert.deepEqual(decisionOf(result, "F1"), { kind: "none", why: "duplicate" });
    assert.equal(decisionOf(result, "F2").kind, "answer");
  });

  it("makes an unreadable item no decision for that finding only", () => {
    const result = parsed({
      findings: [item("F1", { elsewhere: "true" }), item("F2"), "nope", { id: 3 }],
    });
    assert.deepEqual(decisionOf(result, "F1"), { kind: "none", why: "unreadable" });
    assert.equal(decisionOf(result, "F2").kind, "answer");
  });

  it("keeps the first three passages and ignores a fourth", () => {
    const quote = (word: string): string => `${word} passage ${"a".repeat(20)}`;
    const evidence = ["one", "two", "three", "four"].map((word) => ({
      for: "rule",
      source: word === "one" ? " docs/a.md " : `docs/${word}.md`,
      quote: `  ${quote(word)}  `,
      extra: true,
    }));
    const result = parsed({ findings: [item("F1", { evidence })] }, ["F1"]);
    const row = decisionOf(result, "F1");
    assert.equal(row.kind, "answer");
    if (row.kind === "answer") {
      assert.deepEqual(row.answer.evidence, [
        { for: "rule", source: "docs/a.md", quote: quote("one") },
        { for: "rule", source: "docs/two.md", quote: quote("two") },
        { for: "rule", source: "docs/three.md", quote: quote("three") },
      ]);
    }
  });

  it("refuses a passage that does not fit among those three", () => {
    for (const evidence of [
      [{ for: "rule", source: "docs/a.md", quote: "a passage of twenty chars" }, "nope"],
      [{ source: "docs/a.md", quote: "a passage of twenty chars" }],
      [{ for: "wrong", source: "docs/a.md", quote: "a passage of twenty chars" }],
      "nope",
      { source: SOURCE, quote: PASSAGE },
    ]) {
      const result = parsed({ findings: [item("F1", { evidence })] }, ["F1"]);
      assert.deepEqual(decisionOf(result, "F1"), { kind: "none", why: "unreadable" });
    }
  });

  it("caps lengths: over the cap is unreadable, and a long quote still parses", () => {
    const tooLong = "a".repeat(MAX_LINE_CHARS + 1);
    const text = "a".repeat(MAX_TEXT_CHARS);
    const over = parsed(
      {
        findings: [
          item("F1", { remedy: "" }),
          item("F2", { remedy: tooLong }),
          item("F3", { evidence: [{ for: "rule", source: "docs/a.md", quote: `${text}a` }] }),
          item("F4", { reason: `${text}a` }),
          item("F5", { evidence: [{ for: "rule", source: tooLong, quote: "" }] }),
        ],
      },
      ["F1", "F2", "F3", "F4", "F5"],
    );
    for (const id of ["F1", "F2", "F3", "F4", "F5"]) {
      assert.deepEqual(decisionOf(over, id), { kind: "none", why: "unreadable" }, id);
    }
    const kept = parsed(
      {
        findings: [
          item("F1", { evidence: [{ for: "rule", source: "", quote: tooLong }], reason: text }),
        ],
      },
      ["F1"],
    );
    const row = decisionOf(kept, "F1");
    assert.equal(row.kind, "answer");
    if (row.kind === "answer") {
      assert.equal(row.answer.evidence[0]?.quote, tooLong);
      assert.equal(row.answer.reason, text);
    }
  });

  it("treats a missing, repeated or unreadable block as no decision for every finding", () => {
    const ids = ["F1", "F2"];
    const options = { nonce: NONCE, findingIds: ids };
    const unreadable = (text: string): void => {
      const result = parseDecision(text, options);
      assert.deepEqual(
        result.findings.map((row) => row.decision),
        ids.map(() => ({ kind: "none", why: "unreadable" })),
      );
    };
    unreadable("no block here");
    unreadable(
      `${formatResultBlock({ findings: [] }, NONCE)}\n${formatResultBlock({ findings: [] }, NONCE)}`,
    );
    unreadable(formatResultBlock({ findings: "nope" }, NONCE));
    unreadable(
      formatResultBlock(
        { findings: Array.from({ length: MAX_ITEMS + 1 }, () => item("F1")) },
        NONCE,
      ),
    );
    const around = parseDecision(
      `note\n${formatResultBlock({ findings: [item("F1")] }, NONCE)}\nthanks`,
      options,
    );
    assert.equal(decisionOf(around, "F1").kind, "answer");
    assert.deepEqual(decisionOf(around, "F2"), { kind: "none", why: "absent" });
  });

  it("rejects a nonce that is not the one the prompt gave", () => {
    assert.throws(
      () =>
        parseDecision(formatResultBlock({ findings: [] }, NONCE), {
          nonce: "short",
          findingIds: [],
        }),
      TypeError,
    );
  });
});

describe("judgeDecision", () => {
  const KEPT = "The repository maintains this file.";
  const GROUND = { rule: "repo-rule", elsewhere: "not-ours", person: "needs-person" } as const;
  const claims = ["rule", "elsewhere", "person"] as const;
  const stands = (changedHere = true, quote = PASSAGE, source = SOURCE) => ({
    ...{ source, quote, lines: quote, changedHere, newHere: false },
  });
  const refused = (why: DecisionWhy) => ({ withheld: false, why });

  it("withholds on one proven ground, in the order rule, elsewhere, person", () => {
    for (const [at, claim] of claims.entries()) {
      const claimed = Object.fromEntries(claims.slice(at).map((item) => [item, true]));
      assert.deepEqual(judgeDecision(answer(claimed), [file()]), {
        ...{ withheld: true, ground: GROUND[claim], passages: [stands()], reason: REASON },
      });
    }
  });

  it("does not count text the pull request added to a file or removed, whatever ground it is given for", () => {
    for (const claim of claims) {
      const asked = answer({ [claim]: true });
      const added = judgeDecision(asked, [file({ base: KEPT })]);
      assert.deepEqual(added, refused("not-found"), claim);
      const removed = judgeDecision(asked, [file({ head: KEPT })]);
      assert.deepEqual(removed, refused("not-found"), claim);
    }
  });

  it("counts a new file for elsewhere only", () => {
    const added = file({ base: null, newHere: true });
    const copy = judgeDecision(answer({ elsewhere: true }), [added]);
    assert.equal(copy.withheld && copy.passages[0]?.newHere, true);
    const evidence = ["person", "rule"].map((ground) =>
      passage(ground as "person" | "rule", "Changes to this module need a sign-off."),
    );
    const signOff = { ...added, head: "Changes to this module need a sign-off." };
    const asked = answer({ person: true, rule: true, evidence });
    assert.deepEqual(judgeDecision(asked, [signOff]), refused("not-found"));
  });

  it("shows the passage in the middle when its line is too long to show", () => {
    const long = `${"before ".repeat(200)}${PASSAGE}${" after".repeat(200)}`;
    const judged = judgeDecision(answer({ rule: true }), [file({ base: long, head: long })]);
    const lines = judged.withheld ? (judged.passages[0]?.lines ?? "") : "";
    assert.ok(lines.includes(PASSAGE.toLowerCase()), lines);
    assert.ok(lines.length <= 602 && lines.startsWith("…") && lines.endsWith("…"), lines);
  });

  it("does not let a passage prove a ground it was not given for", () => {
    const asked = answer({ rule: true, person: true, evidence: [passage("elsewhere")] });
    assert.deepEqual(judgeDecision(asked, [file()]), refused("quote"));
    const second = answer({ rule: true, person: true, evidence: [passage("person")] });
    const judged = judgeDecision(second, [file()]);
    assert.equal(judged.withheld && judged.ground, "needs-person");
  });

  it("counts a rule in a file the pull request changes elsewhere, and shows the whole lines", () => {
    const quote = "edit the generated files in this folder";
    const line = "Do not edit the generated files in this folder by hand.";
    const judged = judgeDecision(answer({ rule: true, evidence: [passage("rule", quote)] }), [
      file({ base: `${line}\nOld note.`, head: `New note.\n\n - ${line}\nMore.` }),
    ]);
    assert.deepEqual(judged, {
      ...{ withheld: true, ground: "repo-rule", reason: REASON },
      passages: [{ source: SOURCE, quote, lines: `- ${line}`, changedHere: true, newHere: false }],
    });
  });

  it("lists one good passage and leaves out a bad one", () => {
    const missing = "This passage is not in either copy of the file.";
    const evidence = [passage("elsewhere", missing), passage("elsewhere", PASSAGE, "docs/kept.md")];
    const judged = judgeDecision(answer({ elsewhere: true, evidence }), [
      file(),
      file({ path: "docs/kept.md", changedHere: false }),
    ]);
    assert.deepEqual(judged, {
      ...{ withheld: true, ground: "not-ours", reason: REASON },
      passages: [stands(false, PASSAGE, "docs/kept.md")],
    });
  });

  it("never withholds on wrong, or when no ground was claimed", () => {
    assert.deepEqual(judgeDecision(answer({ wrong: true }), [file()]), refused("no-ground"));
    const kept = judgeDecision(answer({ rule: true, wrong: true }), [file()]);
    assert.equal(kept.withheld && kept.ground, "repo-rule");
  });

  it("matches case, white space, CRLF, invisible characters and comment or list leaders", () => {
    const same = (text: string): boolean =>
      judgeDecision(answer({ rule: true }), [file({ head: text })]).withheld;
    assert.ok(same("//  THIS   FILE IS GENERATED\r\n// FROM OUTSIDE THE REPOSITORY.\r\n"));
    assert.ok(same("This file is gener\u200bated from outside the repository."));
    assert.ok(same(` * - <!-- // # ${PASSAGE}`));
    for (const leader of ["//", "#", "*", "/*", "<!--", ">", "-"]) {
      assert.ok(same(`${leader} ${PASSAGE}\r\n`), leader);
    }
  });

  it("refuses a quote that is too short, too long or has no words", () => {
    const judged = (quote: string) =>
      judgeDecision(answer({ rule: true, evidence: [passage("rule", quote)] }), [
        file({ base: quote, head: quote }),
      ]);
    assert.equal(judged("one two three four 5").withheld, true);
    assert.equal(judged(`one two ${"b".repeat(292)}`).withheld, true);
    for (const quote of [
      ...["one two three four.", `one two ${"b".repeat(293)}`, "// short", ""],
      ...["=".repeat(20), "\u200b".repeat(20), "a".repeat(40), "= = = = = = = = = = = ="],
      ...["12 34 56 78 90 12 34 56", "two words 1234567890 1234567890"],
    ]) {
      assert.deepEqual(judged(quote), refused("quote"), JSON.stringify(quote));
    }
  });

  it("refuses a source that is not one repository file", () => {
    const bad = ["", "/docs/a.md", "../a.md", "a/../../x.md", "C:/rules.md", "C:rules.md"];
    for (const source of [...bad, "docs\\a.md", "a/./b.md"]) {
      const evidence = [passage("rule", PASSAGE, source)];
      const judged = judgeDecision(answer({ rule: true, evidence }), [file({ path: source })]);
      assert.deepEqual(judged, refused("source"), source);
    }
  });

  it("does not withhold when the reason, a file or the passage is missing", () => {
    const all = answer({ rule: true, elsewhere: true, person: true });
    assert.deepEqual(judgeDecision({ ...all, reason: "  " }, [file()]), refused("missing"));
    assert.deepEqual(judgeDecision({ ...all, evidence: [] }, [file()]), refused("quote"));
    assert.deepEqual(judgeDecision(all, []), refused("unreadable"));
    assert.deepEqual(judgeDecision(all, [file({ head: null })]), refused("unreadable"));
    // Not known to be new: the base could not be read.
    assert.deepEqual(judgeDecision(all, [file({ base: null })]), refused("unreadable"));
    assert.deepEqual(judgeDecision(all, [file({ head: "" })]), refused("not-found"));
  });
});
