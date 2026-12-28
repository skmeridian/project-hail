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
} from "../../../src/pipeline/types.js";

const NONCE = "n1-0123456789abcdef";
const PASSAGE = "This file is generated from outside the repository.";
const SOURCE = "docs/origin.md";
const REASON = "The file is generated; the source outside has to change.";

function passage(source: string = SOURCE, quote: string = PASSAGE): DecisionPassage {
  return { source, quote };
}

function answer(over: Partial<DecisionAnswer> = {}): DecisionAnswer {
  return {
    id: "F1",
    remedy: "Change the source that generates the file.",
    elsewhere: false,
    person: false,
    rule: false,
    wrong: false,
    evidence: [passage()],
    reason: REASON,
    ...over,
  };
}

function file(over: Partial<DecisionFile> = {}): DecisionFile {
  return { path: SOURCE, head: PASSAGE, base: PASSAGE, changedHere: true, ...over };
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
      source: word === "one" ? " docs/a.md " : `docs/${word}.md`,
      quote: `  ${quote(word)}  `,
      extra: true,
    }));
    const result = parsed({ findings: [item("F1", { evidence })] }, ["F1"]);
    const row = decisionOf(result, "F1");
    assert.equal(row.kind, "answer");
    if (row.kind === "answer") {
      assert.deepEqual(row.answer.evidence, [
        { source: "docs/a.md", quote: quote("one") },
        { source: "docs/two.md", quote: quote("two") },
        { source: "docs/three.md", quote: quote("three") },
      ]);
    }
  });

  it("refuses a passage that does not fit among those three", () => {
    for (const evidence of [
      [{ source: "docs/a.md", quote: "a passage of twenty chars" }, "nope"],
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
          item("F3", { evidence: [{ source: "docs/a.md", quote: `${text}a` }] }),
          item("F4", { reason: `${text}a` }),
          item("F5", { evidence: [{ source: tooLong, quote: "" }] }),
        ],
      },
      ["F1", "F2", "F3", "F4", "F5"],
    );
    for (const id of ["F1", "F2", "F3", "F4", "F5"]) {
      assert.deepEqual(decisionOf(over, id), { kind: "none", why: "unreadable" }, id);
    }
    const kept = parsed(
      { findings: [item("F1", { evidence: [{ source: "", quote: tooLong }], reason: text })] },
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
  it("withholds on one proven ground, in the order rule, elsewhere, person", () => {
    const rule = judgeDecision(answer({ rule: true, elsewhere: true, person: true }), [
      file({ changedHere: false }),
    ]);
    assert.deepEqual(rule, {
      withheld: true,
      ground: "repo-rule",
      passages: [{ source: SOURCE, quote: PASSAGE, changedHere: false }],
      reason: REASON,
    });
    const elsewhere = judgeDecision(answer({ elsewhere: true, person: true }), [
      file({ base: "The repository maintains this file." }),
    ]);
    assert.deepEqual(elsewhere, {
      withheld: true,
      ground: "not-ours",
      passages: [{ source: SOURCE, quote: PASSAGE, changedHere: true }],
      reason: REASON,
    });
    const person = judgeDecision(answer({ person: true }), [
      file({ head: PASSAGE, base: null, changedHere: false }),
    ]);
    assert.deepEqual(person, {
      withheld: true,
      ground: "needs-person",
      passages: [{ source: SOURCE, quote: PASSAGE, changedHere: false }],
      reason: REASON,
    });
  });

  it("does not count a rule the pull request added or removed", () => {
    const kept = "The repository maintains this file.";
    const added = judgeDecision(answer({ rule: true }), [file({ base: kept, head: PASSAGE })]);
    assert.deepEqual(added, { withheld: false, why: "not-found" });
    const removed = judgeDecision(answer({ rule: true }), [file({ base: PASSAGE, head: kept })]);
    assert.deepEqual(removed, { withheld: false, why: "not-found" });
    const other = judgeDecision(answer({ rule: true, elsewhere: true }), [
      file({ base: kept, head: PASSAGE }),
    ]);
    assert.deepEqual(other, {
      withheld: true,
      ground: "not-ours",
      passages: [{ source: SOURCE, quote: PASSAGE, changedHere: true }],
      reason: REASON,
    });
    const gone = judgeDecision(answer({ rule: true, elsewhere: true, person: true }), [
      file({ base: PASSAGE, head: kept }),
    ]);
    assert.deepEqual(gone, { withheld: false, why: "not-found" });
  });

  it("counts a rule in a file the pull request changes elsewhere", () => {
    const rule = "A written rule forbids that change in this repository.";
    const judged = judgeDecision(answer({ rule: true, evidence: [passage(SOURCE, rule)] }), [
      file({ base: `${rule}\nOld note.`, head: `${rule}\nNew note.`, changedHere: true }),
    ]);
    assert.deepEqual(judged, {
      withheld: true,
      ground: "repo-rule",
      passages: [{ source: SOURCE, quote: rule, changedHere: true }],
      reason: REASON,
    });
  });

  it("lists one good passage and leaves out a bad one", () => {
    const missing = "This passage is not in either copy of the file.";
    const judged = judgeDecision(
      answer({
        elsewhere: true,
        evidence: [passage(SOURCE, missing), passage("docs/kept.md", PASSAGE)],
      }),
      [
        file({ head: PASSAGE, base: null, changedHere: true }),
        file({ path: "docs/kept.md", head: PASSAGE, base: null, changedHere: false }),
      ],
    );
    assert.deepEqual(judged, {
      withheld: true,
      ground: "not-ours",
      passages: [{ source: "docs/kept.md", quote: PASSAGE, changedHere: false }],
      reason: REASON,
    });
  });

  it("never withholds on wrong, or when no ground was claimed", () => {
    assert.deepEqual(judgeDecision(answer({ wrong: true }), [file({ head: null, base: null })]), {
      withheld: false,
      why: "no-ground",
    });
    const kept = judgeDecision(answer({ rule: true, wrong: true }), [file()]);
    assert.equal(kept.withheld && kept.ground, "repo-rule");
  });

  it("matches case, white space, CRLF and comment or list leaders", () => {
    const quote = "this file is generated from outside the repository.";
    const messy = `//  THIS   FILE IS GENERATED\r\nFROM OUTSIDE THE REPOSITORY.\r\n`;
    const found = judgeDecision(answer({ elsewhere: true, evidence: [passage(SOURCE, quote)] }), [
      file({ head: messy, base: null }),
    ]);
    assert.equal(found.withheld, true);
    if (found.withheld) assert.equal(found.passages[0]?.quote, quote);
    for (const leader of ["//", "#", "*", "/*", "<!--", ">", "-"]) {
      const led = judgeDecision(answer({ person: true }), [
        file({ head: `${leader} ${PASSAGE}\r\n`, base: null, changedHere: true }),
      ]);
      assert.equal(led.withheld, true, leader);
    }
    const stacked = judgeDecision(answer({ elsewhere: true }), [
      file({ head: ` * - <!-- // # ${PASSAGE}`, base: null, changedHere: false }),
    ]);
    assert.equal(stacked.withheld, true);
    if (stacked.withheld) assert.equal(stacked.passages[0]?.changedHere, false);
    const ruled = judgeDecision(answer({ rule: true }), [
      file({ base: `// ${PASSAGE}`, head: `# ${PASSAGE}\r\n`, changedHere: false }),
    ]);
    assert.equal(ruled.withheld && ruled.ground, "repo-rule");
  });

  it("refuses a quote outside 20 to 300 characters after normalising", () => {
    const exact = "a".repeat(20);
    const held = judgeDecision(answer({ elsewhere: true, evidence: [passage(SOURCE, exact)] }), [
      file({ head: exact, base: null }),
    ]);
    assert.equal(held.withheld, true);
    const full = "b".repeat(300);
    const heldFull = judgeDecision(answer({ rule: true, evidence: [passage(SOURCE, full)] }), [
      file({ base: full, head: full }),
    ]);
    assert.equal(heldFull.withheld, true);
    const edges = ["too short to count.", "a".repeat(301), `// ${"short"}`, ""];
    for (const quote of edges) {
      const refused = judgeDecision(
        answer({ elsewhere: true, evidence: [passage(SOURCE, quote)] }),
        [file({ head: quote, base: null })],
      );
      assert.deepEqual(refused, { withheld: false, why: "quote" }, JSON.stringify(quote));
    }
  });

  it("refuses a source that is not one repository file", () => {
    for (const source of [
      "",
      "/docs/a.md",
      "../a.md",
      "a/../../x.md",
      "C:/rules.md",
      "C:rules.md",
      "docs\\a.md",
      "a/./b.md",
    ]) {
      const refused = judgeDecision(answer({ rule: true, evidence: [passage(source)] }), [file()]);
      assert.deepEqual(refused, { withheld: false, why: "source" }, source);
    }
    const trimmed = judgeDecision(
      answer({ elsewhere: true, evidence: [passage(`  ${SOURCE}  `)] }),
      [file({ base: null })],
    );
    assert.equal(trimmed.withheld && trimmed.passages[0]?.source, SOURCE);
  });

  it("does not withhold when the reason, the file or the passage is missing", () => {
    assert.deepEqual(judgeDecision(answer({ elsewhere: true, reason: "  " }), [file()]), {
      withheld: false,
      why: "missing",
    });
    assert.deepEqual(
      judgeDecision(answer({ elsewhere: true }), [file({ head: null, base: PASSAGE })]),
      { withheld: false, why: "unreadable" },
    );
    assert.deepEqual(judgeDecision(answer({ rule: true }), [file({ head: PASSAGE, base: null })]), {
      withheld: false,
      why: "unreadable",
    });
    assert.deepEqual(judgeDecision(answer({ rule: true }), [file({ head: null, base: PASSAGE })]), {
      withheld: false,
      why: "unreadable",
    });
    assert.deepEqual(
      judgeDecision(answer({ elsewhere: true }), [
        file({ head: "unrelated text in this file", base: null }),
      ]),
      { withheld: false, why: "not-found" },
    );
    assert.deepEqual(
      judgeDecision(answer({ rule: true, elsewhere: true }), [
        file({ head: "unrelated text", base: null }),
      ]),
      { withheld: false, why: "not-found" },
    );
    assert.deepEqual(judgeDecision(answer({ person: true }), [file({ head: "", base: PASSAGE })]), {
      withheld: false,
      why: "not-found",
    });
    assert.deepEqual(judgeDecision(answer({ elsewhere: true, evidence: [] }), [file()]), {
      withheld: false,
      why: "quote",
    });
  });
});
