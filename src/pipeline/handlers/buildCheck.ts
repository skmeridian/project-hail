/** What the host checks on one built commit, in order. No agent call and no write. */
import { addedModuleNeeded } from "../build/addedModules.js";
import { judgeProof } from "../build/judgeProof.js";
import type { ProofFacts, ProofRuling } from "../build/judgeProof.js";
import type { ProvingTest } from "../types.js";
import type { BuildCheckout, BuildTestProof, ChangedPaths } from "./buildPorts.js";
import type { BuildCorrection } from "./issuePrompt.js";

/**
 * Why the pull request is to be opened on hold. Only a person lifts a
 * `concern`. The others say nothing against the change: they are over
 * when the required checks of the pull request are green on the base as it is then. The text is for people, never for a log.
 */
export interface BuildHold {
  readonly kind: "concern" | "red-base" | "known-failures" | "not-proven";
  readonly text: string;
}

export type BuildCheckResult =
  | { readonly kind: "good"; readonly proof: ProofRuling; readonly holds: readonly BuildHold[] }
  /** The agent may correct it. `tell` can hold output of the repository's code: untrusted text. */
  | {
      readonly kind: "again";
      readonly code: BuildCorrection;
      readonly tell: string;
    }
  /** Another turn does not cure it. `rules` are the names of the host's own rules. */
  | { readonly kind: "refused"; readonly code: string; readonly rules: readonly string[] }
  /** Nobody can say. It is neither good nor bad, and the same commit is checked again later. */
  | { readonly kind: "unread"; readonly code: string };

/** The parts of the proof that do not come from running a test. */
export type ProofSurroundings = Pick<
  ProofFacts,
  "changedPaths" | "dependencyApproval" | "neverDocumentation" | "testTampered"
>;

/** Every method answers for exactly the commit it is given. */
export interface BuildCheckPorts {
  readonly checkout: Pick<BuildCheckout, "measure" | "judge" | "runChecks" | "proveTests">;
  /** What the commit changes against the base. Null: not known. */
  readonly changed: (commit: string) => Promise<ChangedPaths | null>;
  /** Concerns about the changed files that the approved plan did not name. A protected path is refused by `judge`. */
  readonly holds: (paths: readonly string[]) => Promise<readonly BuildHold[]>;
  /** Whether the push policy guards the file as a test. */
  readonly isTestFile: (path: string) => boolean;
  readonly surroundings: (paths: readonly string[]) => Promise<ProofSurroundings>;
  /** The text of a file at the commit. Null: it is not a file there, or too large to read. */
  readonly textAt: (path: string, commit: string) => Promise<string | null>;
  /** The most changed lines of a pull request. */
  readonly maxChangedLines: number;
  readonly signal: AbortSignal;
}

const unread = (code: string): BuildCheckResult => ({ kind: "unread", code });
const refused = (code: string, rules: readonly string[] = []): BuildCheckResult => ({
  ...{ kind: "refused", code, rules },
});

/**
 * The repository's own checks: the answer that ends the look, or what a person
 * has to know. A base that is red already is no fault of the change and is
 * soon mended, so the build is not thrown away: its pull request is held.
 */
async function ownChecks(
  ports: BuildCheckPorts,
  commit: string,
): Promise<BuildCheckResult | { readonly kind: "go"; readonly holds: readonly BuildHold[] }> {
  const run = await ports.checkout.runChecks(commit, ports.signal);
  switch (run.kind) {
    case "none":
    case "passed":
      return { kind: "go", holds: [] };
    case "failed":
      return { kind: "again", code: "build-checks-failed", tell: run.output };
    case "not-the-fix":
      return {
        kind: "go",
        holds: [
          { kind: "red-base", text: `The check "${run.name}" fails without this change as well.` },
        ],
      };
    case "held":
      return {
        kind: "go",
        holds: [
          { kind: "known-failures", text: "Tests fail that failed before this change as well." },
        ],
      };
    case "undecided":
    case "unknown":
      return unread("build-checks-unread");
  }
}

const RANK = { proven: 0, exempt: 1, "not proven here": 2, "not proven": 3 } as const;

/** The best ruling over the tests the builder named, or the plan's own when it named none. */
async function proofOf(
  ports: BuildCheckPorts,
  commit: string,
  tests: readonly ProvingTest[],
  changed: ChangedPaths,
): Promise<ProofRuling> {
  const around = await ports.surroundings(changed.paths);
  const none: ProofFacts = {
    ...around,
    ...{ test: { ok: false }, base: { ok: false }, head: { ok: false } },
    ...{ missingModule: { ok: false }, addedModules: { ok: true, value: changed.added } },
  };
  let best = judgeProof(none);
  if (best.outcome === "exempt") return best;
  const named = tests.map(({ file, name }) => ({ file, name, needsAddedModule: false }));
  const runs = named.length === 0 ? [] : await ports.checkout.proveTests(commit, named);
  for (const [index, run] of runs.entries()) {
    const missing = await missingModule(ports, commit, run, changed.added);
    const ruling = judgeProof({
      ...none,
      test: { ok: true, value: run.name },
      base: { ok: true, value: missing === null ? run.base : "missing-import" },
      head: { ok: true, value: run.head },
      missingModule: { ok: true, value: missing },
    });
    // A test that ran and did not pass is not made good by another one.
    if (run.head !== "passed" && run.head !== "cannot-run") return ruling;
    if (index === 0 || RANK[ruling.outcome] < RANK[best.outcome]) best = ruling;
  }
  return best;
}

/**
 * The added file that the test needs and the base does not have, or null.
 * The host reads it from the test itself: the agent's word on it is no fact.
 */
async function missingModule(
  ports: BuildCheckPorts,
  commit: string,
  run: BuildTestProof,
  added: readonly string[],
): Promise<string | null> {
  if (run.base !== "load-failed" || run.head !== "passed") return null;
  const text = await ports.textAt(run.file, commit);
  return text === null ? null : addedModuleNeeded({ path: run.file, text }, added);
}

/**
 * Checks one commit whose id does not change any more: size, the host's rules
 * for what may be pushed, the repository's own checks, and the proof that a
 * test fails without the change. The secret scan comes earlier, before
 * anything is stored (see `runBuild`).
 *
 * Invariant: `good` only when every one of them was read and passed. The
 * cheap ones come first, and code of the commit runs only after the host's
 * rules accepted it.
 */
export async function checkBuild(
  ports: BuildCheckPorts,
  commit: string,
  tests: readonly ProvingTest[],
): Promise<BuildCheckResult> {
  const { changedLines } = await ports.checkout.measure(commit);
  if (!Number.isSafeInteger(changedLines) || changedLines < 0) return unread("build-size-unread");
  if (changedLines > ports.maxChangedLines) return refused("build-over-limit");

  const judged = await ports.checkout.judge(commit);
  if (judged.kind === "nothing-to-push") return refused("build-no-commit");
  if (judged.kind === "refused") {
    return refused("build-policy-refused", [...new Set(judged.violations.map(({ rule }) => rule))]);
  }
  if (judged.kind === "remote-refused") return refused("build-policy-refused", [judged.because]);
  if (!("head" in judged) || judged.head !== commit) return unread("build-paths-unread");

  const changed = await ports.changed(commit);
  if (changed === null || changed.paths.length === 0) return unread("build-paths-unread");
  const holds = await ports.holds(changed.paths);

  const checks = await ownChecks(ports, commit);
  if (checks.kind !== "go") return checks;
  const proof = await proofOf(ports, commit, tests, changed);
  if (proof.outcome === "not proven") {
    return { kind: "again", code: "build-not-proven", tell: proof.reason };
  }
  const later: BuildHold[] =
    proof.outcome === "not proven here" ? [{ kind: "not-proven", text: proof.reason }] : [];
  // Nothing shows that such a change is right, and it may have taken a test away.
  const cut: BuildHold[] = [];
  if (proof.outcome === "exempt" && proof.class === "tests") {
    // The push policy looks for a skipped test only in the files that it takes for tests.
    const unguarded = changed.paths.filter(
      (path) => !changed.added.includes(path) && !ports.isTestFile(path),
    );
    const said = (text: string, paths: readonly string[]): BuildHold => ({
      ...{ kind: "concern", text: `${text} (${paths.slice(0, 3).join(", ")})` },
    });
    if (changed.shortened.length > 0)
      cut.push(said("It changes only tests and takes lines out of one.", changed.shortened));
    else if (unguarded.length > 0)
      cut.push(said("It changes only tests, and one is outside fix.test_paths.", unguarded));
  }
  return { kind: "good", proof, holds: [...holds, ...cut, ...checks.holds, ...later] };
}
