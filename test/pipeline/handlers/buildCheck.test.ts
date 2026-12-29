import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TestRun } from "../../../src/pipeline/build/judgeProof.js";
import { checkBuild } from "../../../src/pipeline/handlers/buildCheck.js";
import type { BuildCheckPorts } from "../../../src/pipeline/handlers/buildCheck.js";
import type { CheckRun, FixPushOutcome } from "../../../src/pipeline/handlers/fixPorts.js";

const COMMIT = "a1".repeat(20);
const TEST = { file: "test/widget.test.ts", name: "turns the widget" };
const OTHER = { file: "test/other.test.ts", name: "does more" };

const HOLD = { kind: "concern", text: "src/price.ts" } as const;

interface Given {
  readonly lines?: number;
  readonly judged?: FixPushOutcome;
  readonly paths?: readonly string[] | null;
  readonly added?: readonly string[];
  readonly shortened?: readonly string[];
  /** Tests that are outside of `fix.test_paths`. */
  readonly unguarded?: readonly string[];
  readonly checks?: CheckRun;
  readonly runs?: Readonly<Record<string, readonly [TestRun, TestRun]>>;
  readonly text?: string | null;
}
function ports(given: Given = {}) {
  const calls: string[] = [];
  const seen = <T>(name: string, commit: string, value: T): Promise<T> => {
    calls.push(name);
    assert.equal(commit, COMMIT);
    return Promise.resolve(value);
  };
  const paths = given.paths === undefined ? ["src/widget.ts"] : given.paths;
  const all: BuildCheckPorts = {
    checkout: {
      measure: (commit) =>
        seen("measure", commit, {
          ...{ changedLines: given.lines ?? 10, files: 1, excludedLines: 0, excludedFiles: 0 },
          ...{ largestFile: null, counted: [] },
        }),
      judge: (commit) =>
        seen("judge", commit, given.judged ?? { kind: "would-push", head: COMMIT, files: 1 }),
      runChecks: (commit) => seen("runChecks", commit, given.checks ?? { kind: "none" }),
      proveTests: (commit, tests) =>
        seen(
          "proveTests",
          commit,
          tests.map(({ file, name }) => {
            const [base, head] = given.runs?.[file] ?? ["assertion-failed", "passed"];
            return { file, name, base, head };
          }),
        ),
    },
    isTestFile: (file) => !(given.unguarded ?? []).includes(file),
    changed: (commit) =>
      seen(
        "changed",
        commit,
        paths === null
          ? null
          : { paths, added: given.added ?? [], shortened: given.shortened ?? [] },
      ),
    holds: (files) => Promise.resolve(files.includes("src/price.ts") ? [HOLD] : []),
    surroundings: (files) =>
      Promise.resolve({
        changedPaths: { ok: true, value: files },
        dependencyApproval: { ok: true, value: false },
        neverDocumentation: { ok: true, value: [] },
        testTampered: { ok: true, value: false },
      }),
    textAt: (_path, commit) =>
      seen("textAt", commit, given.text === undefined ? 'import "../src/new.js";' : given.text),
    ...{ maxChangedLines: 100, signal: new AbortController().signal },
  };
  return { all, calls };
}
const ask = async (given: Given = {}, tests = [TEST]) => {
  const { all, calls } = ports(given);
  return { result: await checkBuild(all, COMMIT, tests), calls };
};

describe("the host's checks of a built commit", () => {
  it("is good when the test fails without the change, and says what holds it", async () => {
    const { result, calls } = await ask({ paths: ["src/price.ts"] });
    assert.ok(result.kind === "good");
    assert.deepEqual([result.proof.outcome, result.holds], ["proven", [HOLD]]);
    assert.deepEqual(calls, ["measure", "judge", "changed", "runChecks", "proveTests"]);
  });

  it("runs no code of a commit that is too large or that the host's rules refuse", async () => {
    const violations = [{ rule: "forbidden-path", action: "refuse" as const }];
    const table: readonly [Given, string, readonly string[]][] = [
      [{ lines: 101 }, "build-over-limit", []],
      [{ judged: { kind: "refused", violations } }, "build-policy-refused", ["forbidden-path"]],
      [
        { judged: { kind: "remote-refused", because: "workflow-files" } },
        ...(["build-policy-refused", ["workflow-files"]] as const),
      ],
      [{ judged: { kind: "nothing-to-push", head: COMMIT } }, "build-no-commit", []],
    ];
    for (const [given, code, rules] of table) {
      const { result, calls } = await ask(given);
      assert.deepEqual(result, { kind: "refused", code, rules });
      assert.ok(!calls.includes("runChecks"));
    }
  });

  it("takes what it cannot read for neither good nor bad", async () => {
    const odd = { name: "unit", why: "not-started" } as const;
    const table: readonly [Given, string][] = [
      [{ lines: Number.NaN }, "build-size-unread"],
      [{ paths: null }, "build-paths-unread"],
      [{ paths: [] }, "build-paths-unread"],
      [{ judged: { kind: "would-push", head: "other", files: 1 } }, "build-paths-unread"],
      [{ checks: { kind: "unknown", ...odd } }, "build-checks-unread"],
    ];
    for (const [given, code] of table) {
      assert.deepEqual((await ask(given)).result, { kind: "unread", code });
    }
  });

  it("gives the agent another turn only for what it can cure", async () => {
    const failed = await ask({ checks: { kind: "failed", name: "unit", output: "1 failed" } });
    assert.deepEqual(failed.result, {
      ...{ kind: "again", code: "build-checks-failed", tell: "1 failed" },
    });
    const old = await ask({ checks: { kind: "not-the-fix", name: "unit" } });
    assert.ok(old.result.kind === "good", "a red base is no fault of the change");
    assert.deepEqual(old.result.holds, [
      { kind: "red-base", text: 'The check "unit" fails without this change as well.' },
    ]);
    const weak = await ask({ runs: { [TEST.file]: ["passed", "passed"] } });
    assert.ok(weak.result.kind === "again");
    assert.equal(weak.result.code, "build-not-proven");
  });

  it("holds a change of tests only that takes lines out of one", async () => {
    const paths = ["test/widget.test.ts"];
    const added = await ask({ paths });
    assert.ok(added.result.kind === "good");
    assert.deepEqual([added.result.proof.outcome, added.result.holds], ["exempt", []]);
    const cut = await ask({ paths, shortened: paths });
    assert.ok(cut.result.kind === "good");
    assert.deepEqual(cut.result.holds, [
      {
        kind: "concern",
        text: "It changes only tests and takes lines out of one. (test/widget.test.ts)",
      },
    ]);
    // A skip added there is seen by nobody else. A new file has nothing to skip.
    const outside = await ask({ paths, unguarded: paths });
    assert.ok(outside.result.kind === "good");
    assert.deepEqual(
      outside.result.holds.map(({ kind }) => kind),
      ["concern"],
    );
    const fresh = await ask({ paths, unguarded: paths, added: paths });
    assert.ok(fresh.result.kind === "good");
    assert.deepEqual(fresh.result.holds, []);
    const proven = await ask({ paths: [...paths, "src/widget.ts"], shortened: paths });
    assert.ok(proven.result.kind === "good");
    assert.deepEqual(proven.result.holds, [], "a test proves this one");
  });

  it("needs one test that proves it, among all that were named", async () => {
    const runs: NonNullable<Given["runs"]> = {
      [TEST.file]: ["passed", "passed"],
      [OTHER.file]: ["assertion-failed", "passed"],
    };
    const { result } = await ask({ runs }, [TEST, OTHER]);
    assert.ok(result.kind === "good" && result.proof.outcome === "proven");
    assert.equal((await ask({}, [])).result.kind, "again", "no test at all");
  });

  it("lets no other test hide one that fails with the change", async () => {
    for (const other of [
      ["cannot-run", "cannot-run"],
      ["assertion-failed", "passed"],
    ] as const) {
      const fails = ["assertion-failed", "assertion-failed"] as const;
      const runs = { [TEST.file]: other, [OTHER.file]: fails };
      for (const tests of [
        [TEST, OTHER],
        [OTHER, TEST],
      ]) {
        assert.equal((await ask({ runs }, tests)).result.kind, "again");
      }
    }
  });

  it("runs no test for documentation, and leaves to CI what cannot run here", async () => {
    const words = await ask({ paths: ["docs/use.md"] }, []);
    assert.ok(words.result.kind === "good" && words.result.proof.outcome === "exempt");
    assert.ok(!words.calls.includes("proveTests"));
    const later = await ask({ runs: { [TEST.file]: ["cannot-run", "cannot-run"] } });
    assert.ok(later.result.kind === "good");
    assert.equal(later.result.proof.outcome, "not proven here");
    assert.deepEqual(
      later.result.holds.map(({ kind }) => kind),
      ["not-proven"],
    );
  });

  it("accepts a test that does not load without a file of the change, and only then", async () => {
    const runs = { [TEST.file]: ["load-failed", "passed"] } as const;
    const needs = await ask({ runs, added: ["src/new.ts"] });
    assert.ok(needs.result.kind === "good" && needs.result.proof.outcome === "proven");
    for (const given of [{ added: ["src/unrelated.ts"] }, { added: ["src/new.ts"], text: null }]) {
      assert.equal((await ask({ runs, ...given })).result.kind, "again");
    }
  });
});
