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
  /** Repository globs that are never documentation, regardless of file type. */
  readonly neverDocumentation: Read<readonly string[]>;
  /** Host checked whether a test was deleted, skipped or removed. */
  readonly testTampered: Read<boolean>;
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

/** Markup types. A program file is not one of these, wherever it sits. */
const MARKUP = new Set(["md", "markdown", "mdown", "mkd", "rst", "adoc", "asciidoc"]);
/** Plain text types, and the extensionless text files a repository commits. */
const TEXT = new Set(["txt", "text"]);
const PLAIN = new Set(["license", "copying", "notice"]);
/** Image types. */
const IMAGE = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "ico",
  "bmp",
  "avif",
  "tif",
  "tiff",
]);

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
  patterns.some(
    (pattern) =>
      matchesGlob(pattern.toLowerCase(), file.toLowerCase()) ||
      (pattern.startsWith("**/") &&
        matchesGlob(pattern.slice(3).toLowerCase(), file.toLowerCase())),
  );

function baseName(file: string): string {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return file.slice(slash + 1);
}

/** Documentation is a text, markup or image type, subject to never-documentation paths. */
function isDocumentation(file: string, extra: readonly string[]): boolean {
  if (matchesAny(extra, file)) return false;
  const name = baseName(file).toLowerCase();
  if (/^(?:cmakelists|requirements.*|constraints|robots)\.txt$/u.test(name)) return false;
  const inDocs = /(^|\/)docs(\/|$)/iu.test(file.replaceAll("\\", "/"));
  if (PLAIN.has(name)) return true;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const extension = name.slice(dot + 1);
  if (MARKUP.has(extension) || IMAGE.has(extension)) return true;
  if (TEXT.has(extension))
    return inDocs || /^(?:readme|changelog|license|notice|authors)(?:[._-].*)?\.txt$/iu.test(name);
  return false;
}

/**
 * The exempt class of one file, ignoring documentation. A dependency file
 * stays a dependency. A file that is both tests and CI is mixed.
 */
function otherClass(file: string): ExemptClass | "mixed" | null {
  if (matchesAny(DEPENDENCY, file)) return "dependency";
  const tests = matchesAny(TESTS, file);
  const ci = matchesAny(CI, file);
  if (tests && ci) return "mixed";
  if (tests) return "tests";
  if (ci) return "ci";
  return null;
}

/**
 * The one class the change belongs to. Documentation is neutral beside
 * another exempt class: tests and documentation are tests, CI and
 * documentation are CI, and a dependency and documentation are a dependency.
 * A program file belongs to none of them.
 */
function exemptClass(files: readonly string[], extra: readonly string[]): ExemptClass | null {
  if (files.length === 0 || files.length > SCAN) return null;
  let shared: ExemptClass | null = null;
  let sawDoc = false;
  for (const file of files) {
    const kind = otherClass(file);
    if (kind === "mixed") return null;
    const doc = isDocumentation(file, extra);
    if (kind === null && !doc) return null;
    if (doc) sawDoc = true;
    if (kind !== null) {
      if (shared === null) shared = kind;
      else if (shared !== kind) return null;
    }
  }
  if (shared !== null) return shared;
  return sawDoc ? "documentation" : null;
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
 * missing module the build itself adds when the test then passes. `cannot-run`
 * on one side does not hide a failed result on the other. What cannot run
 * here, and did not fail, is left to CI and is not a pass. Documentation is
 * by file type, and it is neutral beside tests, CI or an approved dependency.
 * Nothing calls this yet.
 */
export function judgeProof(facts: ProofFacts): ProofRuling {
  if (!facts.neverDocumentation.ok) return notProven("The documentation paths could not be read.");
  if (!facts.changedPaths.ok) return notProven("The changed paths could not be read.");
  if (facts.changedPaths.value.length === 0) return notProven("No path changed.");
  if (facts.changedPaths.value.length > SCAN) {
    return notProven("Not every changed path could be read.");
  }
  const exempt = exemptClass(facts.changedPaths.value, facts.neverDocumentation.value);
  if (exempt === "tests") {
    if (!facts.testTampered.ok)
      return notProven("Whether tests were removed or skipped could not be read.");
    if (facts.testTampered.value)
      return notProven(
        "A test was deleted, skipped or removed, so tests-only changes are not exempt.",
      );
  }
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
  if (base === null || head === null) return notProven("The test result could not be read.");
  const named =
    facts.test.ok &&
    facts.test.value !== "" &&
    facts.test.value === facts.test.value.trim() &&
    !/[\r\n]/u.test(facts.test.value) &&
    facts.test.value.length <= 200;
  const failed = (run: TestRun): boolean => run !== "passed" && run !== "cannot-run";
  if (failed(base) || failed(head)) {
    if (named && base === "missing-import" && head === "passed" && addedThatModule(facts)) {
      return {
        outcome: "proven",
        reason: "The test needed a module this build adds, and it passes on the head.",
      };
    }
    if (named && base === "assertion-failed" && head === "passed") {
      return { outcome: "proven", reason: "The test failed on the base and passes on the head." };
    }
    return notProven(failure(base, head));
  }
  if (base === "cannot-run" || head === "cannot-run") {
    return {
      outcome: "not proven here",
      reason: "The test cannot run here, so this is left to CI and is not a pass.",
    };
  }
  if (!named) return notProven("The plan names no test.");
  return notProven(failure(base, head));
}
