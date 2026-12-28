import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_ITEMS,
  MAX_TEXT_CHARS,
  formatResultBlock,
  parseFixResult,
  parseResolveResult,
  parseResult,
  parseReviewResult,
  repairMessage,
  validateResult,
} from "../../../src/pipeline/protocol/index.js";
import type { CheckedFixResult } from "../../../src/pipeline/protocol/index.js";
import type { ResolveResult, ReviewResult } from "../../../src/pipeline/types.js";

/** The nonce of the run under test. */
const N = "n1-0123456789abcdef";

const head = "a".repeat(40);
const sha = "b".repeat(40);

const review: ReviewResult = {
  verdict: "changes",
  head,
  summary: "One problem in the retry loop.",
  findings: [
    {
      id: "F1",
      severity: "MAJOR",
      title: "Retry never stops",
      body: "The loop has no upper bound.",
      file: "src/widgets/retry.ts",
      line: 12,
      category: "correctness",
    },
    { id: "F2", severity: "MINOR", title: "Typo", body: "In a comment." },
  ],
};

const fix: CheckedFixResult = {
  summary: "Bounded the retry loop.",
  startHead: head,
  commits: [sha],
  dispositions: [
    { finding: "F1", kind: "fixed", sha, test: "test/widgets/retry.test.ts" },
    { finding: "F2", kind: "deferred", note: "Cosmetic.", tracking: "follow-up" },
    {
      finding: "F3",
      kind: "declined",
      reason: "The spec asks for this.",
      specRef: "Spec: keep v1",
    },
  ],
  evidence: [{ command: "pnpm test", outcome: "42 passed" }],
  threadReplies: [{ threadId: "T1", body: "Bounded at five attempts.", resolves: true }],
};

const resolve: ResolveResult = {
  resolved: true,
  summary: "Kept both changes.",
  files: ["src/widgets/list.ts"],
  choices: [{ path: "src/widgets/old.ts", choice: "delete" }],
};

function detailOf(parsed: { ok: boolean; detail?: string; why?: string }): string {
  assert.equal(parsed.ok, false);
  return `${parsed.why ?? ""}: ${parsed.detail ?? ""}`;
}

describe("parseResult round trip", () => {
  it("reads back each role's result exactly", () => {
    assert.deepEqual(parseReviewResult(formatResultBlock(review, N), { nonce: N }), {
      ok: true,
      value: review,
    });
    assert.deepEqual(parseFixResult(formatResultBlock(fix, N), { nonce: N }), {
      ok: true,
      value: fix,
    });
    assert.deepEqual(parseResolveResult(formatResultBlock(resolve, N), { nonce: N }), {
      ok: true,
      value: resolve,
    });
  });

  it("carries the nonce through", () => {
    const text = formatResultBlock(review, "n1-0123456789abcdef");
    assert.equal(parseResult("review", text, { nonce: "n1-0123456789abcdef" }).ok, true);
    assert.equal(parseResult("review", text, { nonce: "n2-0123456789abcdef" }).ok, false);
  });

  it("passes extraction failures through unchanged", () => {
    assert.equal(
      detailOf(parseReviewResult("verdict: pass", { nonce: N })).startsWith("missing"),
      true,
    );
    const twice = `${formatResultBlock(review, N)}\n${formatResultBlock(review, N)}`;
    assert.equal(detailOf(parseReviewResult(twice, { nonce: N })).startsWith("multiple"), true);
  });
});

describe("review schema", () => {
  it("normalises form without changing meaning", () => {
    const parsed = validateResult("review", {
      verdict: " PASS ",
      head: head.toUpperCase(),
      summary: "  fine  ",
      extra: "dropped",
    });
    assert.deepEqual(parsed, {
      ok: true,
      value: { verdict: "pass", head, summary: "fine", findings: [] },
    });
    const lower = validateResult("review", {
      ...review,
      findings: [{ id: "F1", severity: "blocker", title: "t", body: "b", category: "Security" }],
    });
    assert.equal(lower.ok && lower.value.findings[0]?.severity, "BLOCKER");
    assert.equal(lower.ok && lower.value.findings[0]?.category, "security");
  });

  it("omits optional fields instead of setting them to undefined", () => {
    const parsed = validateResult("review", review);
    assert.ok(parsed.ok);
    assert.deepEqual(Object.keys(parsed.value.findings[1] ?? {}), [
      "id",
      "severity",
      "title",
      "body",
    ]);
  });

  const bad: [string, unknown][] = [
    ["verdict outside the enum", { ...review, verdict: "approve" }],
    ["unparseable is not a verdict an agent may claim", { ...review, verdict: "unparseable" }],
    ["missing verdict", { head, summary: "s", findings: [] }],
    ["abbreviated head", { ...review, head: "abc1234" }],
    ["non-hex head", { ...review, head: "g".repeat(40) }],
    ["empty summary", { ...review, summary: "   " }],
    ["oversized summary", { ...review, summary: "x".repeat(MAX_TEXT_CHARS + 1) }],
    ["findings not a list", { ...review, findings: "none" }],
    [
      "too many findings",
      {
        ...review,
        findings: Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({
          id: `F${String(i)}`,
          severity: "MINOR",
          title: "t",
          body: "b",
        })),
      },
    ],
    ["unknown severity", { ...review, findings: [{ ...review.findings[0], severity: "HIGH" }] }],
    ["duplicate finding ids", { ...review, findings: [review.findings[0], review.findings[0]] }],
    ["bad finding id", { ...review, findings: [{ ...review.findings[0], id: "1; rm" }] }],
    ["zero line", { ...review, findings: [{ ...review.findings[0], line: 0 }] }],
    ["fractional line", { ...review, findings: [{ ...review.findings[0], line: 1.5 }] }],
    ["parent path", { ...review, findings: [{ ...review.findings[0], file: "../secrets" }] }],
    ["nested parent path", { ...review, findings: [{ ...review.findings[0], file: "a/../../b" }] }],
    ["absolute path", { ...review, findings: [{ ...review.findings[0], file: "/etc/hosts" }] }],
    ["drive path", { ...review, findings: [{ ...review.findings[0], file: "C:\\x\\y" }] }],
    ["backslash parent", { ...review, findings: [{ ...review.findings[0], file: "a\\..\\b" }] }],
    ["control character", { ...review, findings: [{ ...review.findings[0], file: "a\nb" }] }],
  ];
  for (const [name, value] of bad) {
    it(`rejects ${name}`, () => {
      assert.equal(detailOf(validateResult("review", value)).startsWith("invalid"), true);
    });
  }
});

describe("fix schema", () => {
  it("treats omitted lists as empty", () => {
    assert.deepEqual(validateResult("fix", { summary: "Nothing to change.", startHead: head }), {
      ok: true,
      value: {
        summary: "Nothing to change.",
        startHead: head,
        commits: [],
        dispositions: [],
        evidence: [],
        threadReplies: [],
      },
    });
  });

  it("accepts a no-change, and leaves an escaping path for the host to reject", () => {
    const kept = {
      finding: "F4",
      kind: "no-change" as const,
      ground: "not-ours" as const,
      reason: "The upstream copy has to change.",
      source: "vendor/header.js",
    };
    const parsed = validateResult("fix", { ...fix, dispositions: [kept] });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(parsed.value.dispositions[0], kept);
    assert.equal(
      validateResult("fix", { ...fix, dispositions: [{ ...kept, source: "../outside" }] }).ok,
      true,
    );
  });

  it("does not assume a thread reply resolves the thread", () => {
    const parsed = validateResult("fix", {
      summary: "s",
      startHead: head,
      threadReplies: [{ threadId: "T1", body: "Answered." }],
    });
    assert.equal(parsed.ok && parsed.value.threadReplies[0]?.resolves, false);
  });

  const bad: [string, unknown][] = [
    [
      "a fixed disposition without a commit",
      { ...fix, dispositions: [{ finding: "F1", kind: "fixed" }] },
    ],
    [
      "a declined disposition without a spec reference",
      { ...fix, dispositions: [{ finding: "F1", kind: "declined", reason: "no" }] },
    ],
    ["an unknown disposition kind", { ...fix, dispositions: [{ finding: "F1", kind: "ignored" }] }],
    [
      "two dispositions for one finding",
      {
        ...fix,
        dispositions: [
          { finding: "F1", kind: "fixed", sha },
          { finding: "F1", kind: "deferred", note: "later", tracking: "follow-up" },
        ],
      },
    ],
    ["a missing start head", { summary: "s" }],
    [
      "a no-change without a source",
      {
        ...fix,
        dispositions: [
          { finding: "F4", kind: "no-change", ground: "not-ours", reason: "Upstream." },
        ],
      },
    ],
    [
      "a no-change with an unknown ground",
      {
        ...fix,
        dispositions: [
          {
            finding: "F4",
            kind: "no-change",
            ground: "elsewhere",
            reason: "Upstream.",
            source: "vendor/header.js",
          },
        ],
      },
    ],
    [
      "a deferral without a tracking reference",
      { ...fix, dispositions: [{ finding: "F1", kind: "deferred", note: "later" }] },
    ],
    ["a commit that is not hex", { ...fix, commits: ["HEAD~1"] }],
    [
      "a non-boolean resolves",
      { ...fix, threadReplies: [{ threadId: "T", body: "b", resolves: "yes" }] },
    ],
    ["evidence without an outcome", { ...fix, evidence: [{ command: "pnpm test" }] }],
  ];
  for (const [name, value] of bad) {
    it(`rejects ${name}`, () => {
      assert.equal(detailOf(validateResult("fix", value)).startsWith("invalid"), true);
    });
  }
});

describe("resolve schema", () => {
  it("accepts an unresolved result with a reason", () => {
    const value = {
      resolved: false,
      summary: "Both sides rewrote the parser.",
      reason: "Needs a human choice.",
    };
    assert.deepEqual(validateResult("resolve", value), {
      ok: true,
      value: { ...value, files: [], choices: [] },
    });
  });

  it("rejects unresolved without a reason, a path outside and an unclear choice", () => {
    assert.match(detailOf(validateResult("resolve", { resolved: false, summary: "s" })), /reason/u);
    assert.equal(validateResult("resolve", { ...resolve, files: ["../x"] }).ok, false);
    const chosen = (...choices: unknown[]) => validateResult("resolve", { ...resolve, choices }).ok;
    assert.equal(chosen({ path: "a.ts", choice: "keep" }), true);
    assert.equal(chosen({ path: "a.ts", choice: "either" }), false);
    assert.equal(chosen({ path: "../a.ts", choice: "keep" }), false);
    const both = [
      { path: "a.ts", choice: "keep" },
      { path: "a.ts", choice: "delete" },
    ];
    assert.equal(chosen(...both), false);
  });
});

describe("failure details and repair", () => {
  it("names fields and rules but never the received value", () => {
    const leak = "Zq9value-that-must-not-leak";
    const parsed = validateResult("review", {
      verdict: leak,
      head: leak,
      summary: "s",
      findings: [{ id: leak + " x", severity: leak, title: "t", body: "b", file: `../${leak}` }],
    });
    const detail = detailOf(parsed);
    assert.ok(!detail.includes(leak));
    assert.match(detail, /verdict/u);
    assert.match(detail, /head/u);
  });

  it("caps the number of issues it lists", () => {
    const findings = Array.from({ length: 20 }, () => ({ id: "!" }));
    const detail = detailOf(validateResult("review", { ...review, findings }));
    assert.match(detail, /and \d+ more$/u);
    assert.ok(detail.length < 1500);
  });

  it("builds a short repair message from the host's own words", () => {
    const failed = parseReviewResult("I think this passes.", { nonce: N });
    assert.ok(!failed.ok);
    const message = repairMessage(failed, "n1-0123456789abcdef");
    assert.match(message, /missing/u);
    assert.ok(message.includes("HAIL-RESULT-BEGIN n1-0123456789abcdef"));
    assert.ok(message.includes("HAIL-RESULT-END n1-0123456789abcdef"));
    assert.ok(!message.includes("I think this passes"));
    assert.ok(message.length < 600);
  });
});
