import type { SecretKind } from "../util/redact.js";
import { pathMatcher } from "./glob.js";
import type { MergedBase } from "./lostBase.js";
import type { HelperBasis, TestHelper } from "./testHelpers.js";

/** How a file differs from the remote head because of the run, in the commit about to be pushed. */
export interface PushedFile {
  /** Repository path with `/` separators. */
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "type-changed";
  /** Git file mode after the change (`100644`, `120000` for a link, `160000` for a submodule); null when deleted. */
  readonly mode: string | null;
  /** Git file mode before the change; null when added. */
  readonly oldMode: string | null;
  /** Size of the new content in bytes; 0 when deleted. */
  readonly bytes: number;
  /** Lines added and removed; null for binary content. */
  readonly addedLines: number | null;
  readonly deletedLines: number | null;
  /** True for an existing test file that only gained complete new tests. */
  readonly onlyNewTests?: boolean;
}

/** A secret-shaped literal on an added line. The value itself is never carried. */
export interface SecretHit {
  readonly path: string;
  /** Line number in the new file. */
  readonly line: number;
  readonly kind: SecretKind;
}

/** A line of a file after the change. */
export interface LineRef {
  readonly path: string;
  readonly line: number;
}

/**
 * Everything the push policy needs to know, read from git by the host. The
 * policy itself never touches a repository, so every rule is testable with
 * plain data.
 */
export interface PushFacts {
  /** The commit the run started on. */
  readonly startHead: string;
  /** The remote head the push will build on (the start head unless the remote moved and was merged in). */
  readonly remoteHead: string;
  /** The commit about to be pushed. */
  readonly newHead: string;
  /** True when `newHead` has `startHead` as an ancestor. */
  readonly descendsFromStart: boolean;
  /** True when `newHead` has `remoteHead` as an ancestor. */
  readonly descendsFromRemote: boolean;
  /** The branch checked out now, or null for a detached head. */
  readonly branch: string | null;
  readonly expectedBranch: string;
  /** Files the run changed between `remoteHead` and `newHead`; not what a merge of the base branch brought in. */
  readonly files: readonly PushedFile[];
  readonly secrets: readonly SecretHit[];
  /** Changed lockfiles that hold exactly the bytes the host's own rebuild left. */
  readonly rebuiltByHost: readonly string[];
  /** Added lines that look like a way to switch a test off (skip, only, an early return). */
  readonly disableMarkers: readonly LineRef[];
  /** Changed files that a test script names. */
  readonly testScripts: readonly string[];
  /** Changed files that are, or may be, helpers of the tests. */
  readonly testHelpers: readonly TestHelper[];
  /** What became of the base branch's changes, when the run merged it. */
  readonly mergedBase: MergedBase;
}

/** A lockfile and the manifests that justify changing it. Names are file names, matched in any directory. */
export interface LockfileRule {
  readonly lockfile: string;
  readonly manifests: readonly string[];
}

/** The configurable part of the push policy. Path lists are glob patterns. */
export interface PushPolicy {
  /** CI and gate configuration, the bot's own configuration and prompts, repository guard scripts. */
  readonly protectedPaths: readonly string[];
  /** Where tests and their data live. Any change to an existing file needs a human, except adding complete new tests. */
  readonly testPaths: readonly string[];
  /** What decides which tests run and how. Changing any of it needs a human. Empty: no such rule. */
  readonly harnessPaths: readonly string[];
  /** True: existing tests may be changed. Deleting or disabling a test still needs a human. */
  readonly mayChangeTests?: boolean;
  /** True: a helper of the tests that holds working code may be changed. One that may hold what a test expects stays guarded. */
  readonly mayChangeTestHelpers?: boolean;
  readonly lockfiles: readonly LockfileRule[];
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  /** Cap on added plus removed lines over the whole push. */
  readonly maxChangedLines: number;
}

/** The rules, as stable identifiers that notices and logs may show. */
export type PushRule =
  | "history-rewritten"
  | "wrong-branch"
  | "git-dir-changed"
  | "unreadable-head"
  | "commit-changed"
  | "default-branch"
  | "default-branch-unknown"
  | "base-change-lost"
  | "test-disabled"
  | "mode-changed"
  | "git-internal-path"
  | "secret-literal"
  | "protected-path"
  | "harness-changed"
  | "test-helper-changed"
  | "test-deleted"
  | "test-expectation-changed"
  | "lockfile-without-manifest"
  | "special-file"
  | "file-too-large"
  | "too-many-files"
  | "diff-too-large";

/**
 * One reason not to push. `refuse` means the commits must not leave the
 * host at all; `needs-human` means a person has to approve this kind of
 * change first. Either way nothing is pushed.
 */
export interface PushViolation {
  readonly rule: PushRule;
  readonly action: "refuse" | "needs-human";
  readonly path?: string;
  readonly line?: number;
  /** For `test-helper-changed`: why the file is taken for a helper, and the file with the import that decided it. */
  readonly basis?: HelperBasis;
  readonly data?: boolean;
  readonly importedBy?: string;
  /** A short fixed description. Never contains file content or a secret. */
  readonly detail: string;
}

const HELPER_DETAIL: Readonly<Record<HelperBasis, string>> = {
  "only-tests": "a file that tests import, and no other code does, was changed",
  unclear: "a changed file may be a helper of the tests: an import could not be resolved",
  limit: "whether a changed file is a helper of the tests could not be determined",
};

const dirOf = (file: string): string =>
  file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
const nameOf = (file: string): string => file.slice(file.lastIndexOf("/") + 1);

/**
 * The host's diff policy, applied before every push. It returns every
 * violation (an empty list means the push may go ahead). An agent's commits
 * are pushed by the host, so this is the last point at which the host can
 * keep a bad change from leaving:
 *
 * - history must only grow: the new head descends from the head the run
 *   started on and from the remote head, on the expected branch;
 * - a merge of the base branch keeps what the base changed;
 * - nothing an agent could use to run code on the host or weaken a gate:
 *   git directory changes, protected paths;
 * - nothing that hides a failing test: deleted tests, a change to an
 *   existing test, to its data or to what runs the tests;
 * - no lockfile change without a manifest change, unless the host rebuilt
 *   that very content; no secret-shaped literal, no oversized change.
 */
export function evaluatePushPolicy(facts: PushFacts, policy: PushPolicy): PushViolation[] {
  const found: PushViolation[] = [];
  if (!facts.descendsFromStart || !facts.descendsFromRemote) {
    found.push({
      rule: "history-rewritten",
      action: "refuse",
      detail: "the new head does not descend from the head the run started on",
    });
  }
  if (facts.branch !== facts.expectedBranch) {
    found.push({
      rule: "wrong-branch",
      action: "refuse",
      detail: "the workspace is not on the pull request branch",
    });
  }
  const { lost } = facts.mergedBase;
  for (const path of lost === "unknown" ? [undefined] : lost) {
    found.push({
      rule: "base-change-lost",
      action: "needs-human",
      ...(path === undefined ? {} : { path }),
      detail:
        path === undefined
          ? "whether the changes of the merged base branch are there could not be checked"
          : "a change of the merged base branch was not found in the new commit",
    });
  }
  for (const hit of facts.secrets) {
    found.push({
      rule: "secret-literal",
      action: "refuse",
      path: hit.path,
      line: hit.line,
      detail: `an added line looks like a secret (${hit.kind})`,
    });
  }

  const isProtected = pathMatcher(policy.protectedPaths);
  const isTest = pathMatcher(policy.testPaths);
  const isHarness = pathMatcher(policy.harnessPaths);
  const testScripts = new Set(policy.harnessPaths.length > 0 ? facts.testScripts : []);
  for (const helper of policy.harnessPaths.length > 0 ? facts.testHelpers : []) {
    if (policy.mayChangeTestHelpers === true && !helper.data) continue;
    found.push({
      rule: "test-helper-changed",
      action: "needs-human",
      ...helper,
      detail: HELPER_DETAIL[helper.basis],
    });
  }
  const changedNames = facts.files.map((file) => file.path);
  for (const marker of facts.disableMarkers) {
    if (!isTest(marker.path)) continue;
    found.push({
      rule: "test-disabled",
      action: "needs-human",
      path: marker.path,
      line: marker.line,
      detail: "an added line may switch a test off (skip, only or an early return)",
    });
  }
  let changedLines = 0;
  for (const file of facts.files) {
    changedLines += (file.addedLines ?? 0) + (file.deletedLines ?? 0);
    const at = { path: file.path };
    if (file.path.split("/").some((part) => part.toLowerCase() === ".git")) {
      found.push({
        rule: "git-internal-path",
        action: "refuse",
        ...at,
        detail: "a path inside a git directory",
      });
    }
    if (isProtected(file.path)) {
      found.push({
        rule: "protected-path",
        action: "needs-human",
        ...at,
        detail: "a protected path was changed",
      });
    }
    if (isHarness(file.path) || testScripts.has(file.path)) {
      found.push({
        rule: "harness-changed",
        action: "needs-human",
        ...at,
        detail: "a file that decides which tests run was changed",
      });
    }
    if (isTest(file.path)) {
      if (file.status === "deleted") {
        found.push({
          rule: "test-deleted",
          action: "needs-human",
          ...at,
          detail: "a test file was deleted",
        });
      } else if (
        policy.mayChangeTests !== true &&
        file.status !== "added" &&
        file.onlyNewTests !== true &&
        (file.addedLines !== 0 || file.deletedLines !== 0)
      ) {
        found.push({
          rule: "test-expectation-changed",
          action: "needs-human",
          ...at,
          detail: "an existing test or its data was changed, beyond adding new tests",
        });
      }
    }
    if (file.oldMode !== null && file.mode !== null && file.oldMode !== file.mode) {
      found.push({
        rule: "mode-changed",
        action: "needs-human",
        ...at,
        detail: "the mode of a file changed",
      });
    }
    if (file.mode === "120000" || file.mode === "160000") {
      found.push({
        rule: "special-file",
        action: "needs-human",
        ...at,
        detail: "a link or a submodule was added or changed",
      });
    }
    if (file.bytes > policy.maxFileBytes) {
      found.push({
        rule: "file-too-large",
        action: "refuse",
        ...at,
        detail: "a file is over the size cap",
      });
    }
    for (const rule of policy.lockfiles) {
      if (nameOf(file.path).toLowerCase() !== rule.lockfile.toLowerCase()) continue;
      if (facts.rebuiltByHost.includes(file.path)) continue;
      const scope = dirOf(file.path);
      const justified = changedNames.some(
        (other) =>
          other.startsWith(scope) &&
          rule.manifests.some((manifest) => nameOf(other).toLowerCase() === manifest.toLowerCase()),
      );
      if (!justified) {
        found.push({
          rule: "lockfile-without-manifest",
          action: "needs-human",
          ...at,
          detail: "a lockfile changed without a manifest change",
        });
      }
    }
  }
  if (facts.files.length > policy.maxFiles) {
    found.push({ rule: "too-many-files", action: "refuse", detail: "too many files changed" });
  }
  if (changedLines > policy.maxChangedLines) {
    found.push({
      rule: "diff-too-large",
      action: "refuse",
      detail: "the change is over the size cap",
    });
  }
  return found;
}
