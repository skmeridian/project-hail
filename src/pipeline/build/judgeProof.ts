import { matchesGlob } from "../aiSkip.js";
import type { Read } from "./facts.js";

/** How one run of the named test ended. The host ran it. */
export type TestRun =
  | "assertion-failed"
  | "passed"
  | "load-failed"
  | "missing-import"
  | "timed-out"
  | "zero-tests"
  | "cannot-run";

/** An exempt class, taken only from the paths that changed. */
export type ExemptClass = "documentation" | "tests" | "ci" | "dependency";

/** What the host knows about the proof. */
export interface ProofFacts {
  /** The test the plan named. */
  readonly test: Read<string>;
  readonly base: Read<TestRun>;
  readonly head: Read<TestRun>;
  /** The module a missing import named, or null when the run was not that. */
  readonly missingModule: Read<string | null>;
  /** Modules the build itself adds. */
  readonly addedModules: Read<readonly string[]>;
  readonly changedPaths: Read<readonly string[]>;
  /**
   * True only when a person approved this exact dependency patch. Any other
   * approval, including an approval of a different patch, is false.
   */
  readonly dependencyApproval: Read<boolean>;
}

/** Whether the change is proved, exempt, or neither. `not proven here` is not a pass. */
export type ProofRuling =
  | { readonly outcome: "proven"; readonly reason: string }
  | { readonly outcome: "not proven"; readonly reason: string }
  | { readonly outcome: "not proven here"; readonly reason: string }
  | { readonly outcome: "exempt"; readonly class: ExemptClass; readonly reason: string };

const RUNS: readonly TestRun[] = [
  "assertion-failed",
  "passed",
  "load-failed",
  "missing-import",
  "timed-out",
  "zero-tests",
  "cannot-run",
];

const SCAN = 1000;

const DOC = [
  "**/*.md",
  "**/*.markdown",
  "**/*.rst",
  "**/*.adoc",
  "**/*.asciidoc",
  "**/docs/**",
  "**/doc/**",
  "**/changelog.d/**",
  "**/CHANGELOG.md",
  "**/LICENSE",
  "**/LICENSE.md",
  "**/COPYING",
  "**/NOTICE",
];

const TESTS = [
  "**/test/**",
  "**/tests/**",
  "**/spec/**",
  "**/__tests__/**",
  "**/__snapshots__/**",
  "**/fixtures/**",
  "**/__fixtures__/**",
  "**/testdata/**",
  "**/test-data/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.*",
  "**/*_spec.*",
  "**/test_*.py",
  "**/*Test.java",
  "**/*Test.kt",
  "**/*Tests.cs",
];

const CI = [
  "**/.github/workflows/**",
  "**/.github/actions/**",
  "**/.gitea/workflows/**",
  "**/.forgejo/workflows/**",
  "**/.gitlab-ci.yml",
  "**/.gitlab/ci/**",
  "**/azure-pipelines*.yml",
  "**/.azure-pipelines/**",
  "**/bitbucket-pipelines.yml",
  "**/.circleci/**",
  "**/Jenkinsfile",
];

const DEPENDENCY = [
  "**/package.json",
  "**/pnpm-workspace.yaml",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "**/pyproject.toml",
  "**/poetry.lock",
  "**/uv.lock",
  "**/requirements*.txt",
  "**/go.mod",
  "**/go.sum",
  "**/Gemfile",
  "**/Gemfile.lock",
  "**/composer.json",
  "**/composer.lock",
  "**/pom.xml",
  "**/build.gradle*",
  "**/packages.lock.json",
  "**/*.csproj",
];

const notProven = (reason: string): ProofRuling => ({ outcome: "not proven", reason });

const matchesAny = (patterns: readonly string[], file: string): boolean =>
  patterns.some((pattern) => matchesGlob(pattern, file));

/** One class for one file. A dependency file stays a dependency. */
function fileClass(file: string): ExemptClass | null {
  if (matchesAny(DEPENDENCY, file)) return "dependency";
  const hits: ExemptClass[] = [];
  if (matchesAny(DOC, file)) hits.push("documentation");
  if (matchesAny(TESTS, file)) hits.push("tests");
  if (matchesAny(CI, file)) hits.push("ci");
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

/** The one class every changed path shares, or null. */
function exemptClass(files: readonly string[]): ExemptClass | null {
  if (files.length === 0 || files.length > SCAN) return null;
  let shared: ExemptClass | null = null;
  for (const file of files) {
    const found = fileClass(file);
    if (found === null) return null;
    if (shared === null) shared = found;
    else if (shared !== found) return null;
  }
  return shared;
}

function isRun(value: string): value is TestRun {
  return (RUNS as readonly string[]).includes(value);
}

function moduleKey(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function addedThatModule(facts: ProofFacts): boolean {
  if (!facts.missingModule.ok || facts.missingModule.value === null) return false;
  if (!facts.addedModules.ok) return false;
  const missing = moduleKey(facts.missingModule.value);
  if (missing === "") return false;
  return facts.addedModules.value.some((added) => moduleKey(added) === missing);
}

const EXEMPT_REASON: Readonly<Record<ExemptClass, string>> = {
  documentation: "Only documentation changed, so a failing test is not required.",
  tests: "Only tests changed, so a failing test is not required.",
  ci: "Only CI changed, so a failing test is not required.",
  dependency:
    "The dependency change is approved as exactly this patch, so a failing test is not required.",
};

function failure(base: TestRun, head: TestRun): string {
  if (base === "passed") return "The test already passed on the base.";
  if (base === "timed-out" || head === "timed-out")
    return "The test timed out, so this is not proof.";
  if (base === "zero-tests" || head === "zero-tests") return "No test ran, so this is not proof.";
  if (base === "load-failed" || head === "load-failed")
    return "The test did not load, so this is not proof.";
  if (base === "missing-import") return "A missing import is not proof.";
  if (head !== "passed") return "The test does not pass on the head.";
  return "The test did not fail on the base.";
}

/**
 * Proves a named test from what the host ran at the base and at the head.
 * An assertion that failed on the base and passes on the head is proof. A
 * load failure, a missing import, a timeout or zero tests is not, except a
 * missing module the build itself adds when the test then passes. What cannot
 * run here is left to CI and is not a pass. Documentation, tests only, CI
 * only, and a dependency update approved as exactly that patch are exempt,
 * and only from the paths that changed. Nothing calls this yet.
 */
export function judgeProof(facts: ProofFacts): ProofRuling {
  if (!facts.changedPaths.ok) return notProven("The changed paths could not be read.");
  if (facts.changedPaths.value.length === 0) return notProven("No path changed.");
  if (facts.changedPaths.value.length > SCAN) {
    return notProven("Not every changed path could be read.");
  }
  const exempt = exemptClass(facts.changedPaths.value);
  if (exempt === "documentation" || exempt === "tests" || exempt === "ci") {
    return { outcome: "exempt", class: exempt, reason: EXEMPT_REASON[exempt] };
  }
  if (
    exempt === "dependency" &&
    facts.dependencyApproval.ok &&
    facts.dependencyApproval.value === true
  ) {
    return { outcome: "exempt", class: "dependency", reason: EXEMPT_REASON.dependency };
  }

  const base = facts.base.ok && isRun(facts.base.value) ? facts.base.value : null;
  const head = facts.head.ok && isRun(facts.head.value) ? facts.head.value : null;
  if (base === "cannot-run" || head === "cannot-run") {
    return {
      outcome: "not proven here",
      reason: "The test cannot run here, so this is left to CI and is not a pass.",
    };
  }
  if (base === null || head === null) return notProven("The test result could not be read.");
  if (!facts.test.ok || facts.test.value === "" || facts.test.value !== facts.test.value.trim()) {
    return notProven("The plan names no test.");
  }
  if (/[\r\n]/u.test(facts.test.value) || facts.test.value.length > 200) {
    return notProven("The plan names no test.");
  }
  if (base === "missing-import" && head === "passed" && addedThatModule(facts)) {
    return {
      outcome: "proven",
      reason: "The test needed a module this build adds, and it passes on the head.",
    };
  }
  if (base === "assertion-failed" && head === "passed") {
    return { outcome: "proven", reason: "The test failed on the base and passes on the head." };
  }
  return notProven(failure(base, head));
}
