import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";

import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { FixClaimObservation } from "../../pipeline/protocol/claims.js";
import { parseDuration } from "../../util/duration.js";
import { LinkLeadsOutError, withCleanTree } from "../../workspace/cleanTree.js";
import type { CleanTree, CleanTreeDeps, TreeOverlay } from "../../workspace/cleanTree.js";
import { pathMatcher } from "../../workspace/glob.js";
import type { ClaimedTest, RunClaimedTest } from "./checkouts.js";
import { commandEnv, runHostCommand } from "./hostCommands.js";
import type { HostCommand, HostCommandDeps } from "./hostCommands.js";
import { readReport } from "./reportFile.js";
import { fileFailed, GROUP_SEPARATOR, testsNamed } from "./testReport.js";
import type { ReportFormat } from "./testReport.js";

type Observed = FixClaimObservation["run"];
/** How one run of the test ended, and whether the runner reported its file as failed to load. */
export type RunOutcome =
  | Exclude<Observed, { kind: "passed" | "not-found" }>
  | { readonly kind: "passed"; readonly testsRun: number }
  | { readonly kind: "not-found"; readonly fileFailed: boolean };

/** A directory with one of these is a package of its own: its tests are run from there. */
const PACKAGE_MARKERS = [
  ...["package.json", "pyproject.toml", "setup.cfg", "setup.py", "go.mod", "Cargo.toml"],
  ...["pom.xml", "build.gradle", "build.gradle.kts", "Gemfile", "composer.json", "mix.exs"],
];

/** How to run one named test of the files it covers (`checks.claim_tests`). */
export interface ClaimTestCommand extends HostCommand {
  readonly files: readonly string[];
  readonly report: ReportFormat;
}

/** What is run to check a claim in one repository. */
export interface ClaimSettings {
  /** Preparation, such as installing dependencies. A failure says nothing about the claim. */
  readonly setup: readonly HostCommand[];
  readonly tests: readonly ClaimTestCommand[];
  /** What decides which tests run and how; taken from the base branch for every run. */
  readonly harnessPaths: readonly string[];
  /** Tests, their helpers and their data: what is put on the old code to see the test fail there. */
  readonly testPaths: readonly string[];
}

/** The claim settings of a repository; no test command for one that is not configured. */
export function claimSettingsFor(config: HailConfig, repo: RepoRef): ClaimSettings {
  const found = configFor(config, repo.slug);
  if (found?.forge !== repo.forgeId) {
    return { setup: [], tests: [], harnessPaths: [], testPaths: [] };
  }
  return {
    setup: found.checks.setup.map(({ name, run, timeout }) => ({
      ...{ name, run, timeoutMs: parseDuration(timeout) },
    })),
    tests: found.checks.claim_tests.map(({ files, run, report, timeout }) => ({
      ...{ name: "claimed test", files, run, report, timeoutMs: parseDuration(timeout) },
    })),
    harnessPaths: found.fix.harness_paths,
    testPaths: found.fix.test_paths,
  };
}

/** One test to run, and the job it runs for. */
export type TestTarget = Omit<ClaimedTest, "sha" | "startHead">;

/** Runs of one test in the files of different commits. */
export interface TestRuns {
  /**
   * Runs the test in the files of `commit`, with the base branch's harness;
   * null without the test's file there. `harnessChanged`: the commit's own
   * harness, or a file of `more`, was a different one.
   */
  at(
    commit: string,
    ...more: TreeOverlay[]
  ): Promise<{ readonly outcome: RunOutcome; readonly harnessChanged: boolean } | null>;
  /** Whether a file decides how the test runs. The test itself never does. */
  isHarness(file: string): boolean;
}

/** What {@link createClaimTestRunner} needs. */
export interface ClaimTestOptions extends HostCommandDeps, CleanTreeDeps {
  readonly tracker: HostCommandDeps["tracker"];
  settingsFor(repo: RepoRef): ClaimSettings;
}

/** The test's own name, without the groups a runner prints before it. */
const ownName = (name: string): string => name.split(GROUP_SEPARATOR).at(-1) ?? name;

/**
 * Fills the placeholders of a configured command. Pure.
 *
 * Invariant: a claim's text only ever becomes part of one argument, in one
 * pass, so it cannot add an argument or another placeholder. Text that could
 * be read as an option, or that a Windows command shim would interpret, is
 * refused with null.
 */
export function fillCommand(
  run: readonly string[],
  claim: { readonly file: string; readonly name: string; readonly report: string },
  platform: NodeJS.Platform,
): string[] | null {
  const name = ownName(claim.name);
  const given = [claim.file, name];
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  const unsafe = platform === "win32" ? /^-|[\u0000-\u001f"%&|<>^!]/u : /^-|[\u0000-\u001f]/u;
  if (name === "" || given.some((text) => unsafe.test(text))) return null;
  const values: Readonly<Record<string, string>> = {
    file: claim.file,
    name,
    name_pattern: name.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&"),
    report: claim.report,
  };
  return run.map((arg) =>
    arg.replace(
      /\{(file|name|name_pattern|report)\}/gu,
      (whole, key: string) => values[key] ?? whole,
    ),
  );
}

const isFile = async (file: string): Promise<boolean> =>
  stat(file).then(
    (found) => found.isFile(),
    () => false,
  );

/** The nearest directory at or above the test that is a package, inside the tree. */
async function packageRootOf(repoDir: string, test: string): Promise<string> {
  const parts = test.split("/").slice(0, -1);
  for (; parts.length > 0; parts.pop()) {
    for (const marker of PACKAGE_MARKERS) {
      if (await isFile(path.join(repoDir, ...parts, marker))) return parts.join("/");
    }
  }
  return "";
}

/**
 * Builds what runs one named test in the files of a commit.
 *
 * Invariants:
 * - Only the named test's result counts, as the runner's own report file
 *   states it. Not the exit code, not the console output, not other tests.
 * - What decides how tests run (`harnessPaths`) is the base branch's, not the
 *   pull request's.
 * - The command is the operator's. The target fills placeholders only.
 * - It runs in a clean tree (see `withCleanTree`), with the agents'
 *   environment allowlist and no agent key, under a time limit, and its
 *   whole process tree is gone before this resolves. A command that could not
 *   be ended keeps its directory.
 *
 * The code under test is the pull request's and runs with the account of the
 * worker, so a pass is evidence and not proof.
 *
 * @returns null for a test that no command of the repository covers
 */
export function createTestRuns(options: ClaimTestOptions): (target: TestTarget) => TestRuns | null {
  const { platform } = options;

  /** Runs one command to its end. True or false: it finished, with that success. Null: it did not. */
  const runOne = async (
    command: HostCommand,
    cwd: string,
    env: Readonly<Record<string, string>>,
    { jobId, signal, onActivity }: TestTarget,
    { repoDir, scratchDir, leave }: CleanTree,
  ): Promise<boolean | null> => {
    // Output is progress: without it a long run looks like a job that hangs. It is not a result.
    const onLine = (): void => onActivity?.();
    const at = {
      ...{ cwd, ownDirs: [repoDir, scratchDir], env, jobId, signal },
      ...{ event: "claim.command", onLeft: leave, onLine },
    };
    const end = await runHostCommand(options, command, at);
    return end === "passed" ? true : end === "failed" ? false : null;
  };

  const runIn = async (
    tree: CleanTree,
    claim: TestTarget,
    setup: readonly HostCommand[],
    command: ClaimTestCommand,
  ): Promise<RunOutcome> => {
    const broken = (detail: string): RunOutcome => ({ kind: "infra-error", detail });
    const env = await commandEnv(options, tree);
    for (const step of setup) {
      if ((await runOne(step, tree.repoDir, env, claim, tree)) !== true) {
        return broken(`the setup command "${step.name}" failed`);
      }
    }
    const root = await packageRootOf(tree.repoDir, claim.test);
    const report = path.join(tree.scratchDir, `report-${randomUUID()}`);
    const file = root === "" ? claim.test : claim.test.slice(root.length + 1);
    const run = fillCommand(command.run, { file, name: claim.testName, report }, platform);
    if (run === null) return broken("the test's name cannot be passed to a command");
    const cwd = path.join(tree.repoDir, root);
    if ((await runOne({ ...command, run }, cwd, env, claim, tree)) === null) {
      return broken("the test did not finish");
    }
    const written = await readReport(command.report, report);
    if (written === null) return broken("the test runner wrote no readable report");
    const { tests } = written;
    const ran = testsNamed(tests, claim.testName, file).filter(
      (test) => test.outcome !== "skipped",
    );
    if (ran.length === 0) return { kind: "not-found", fileFailed: fileFailed(tests, file) };
    const failed = ran.some((test) => test.outcome === "failed");
    return { kind: failed ? "failed" : "passed", testsRun: ran.length };
  };

  return (target) => {
    const { setup, tests, harnessPaths } = options.settingsFor(target.workspace.repo);
    const command = tests.find(({ files }) => pathMatcher(files)(target.test));
    if (command === undefined) return null;
    const matchesHarness = pathMatcher(harnessPaths);
    const isHarness = (file: string): boolean => file !== target.test && matchesHarness(file);
    const harness: TreeOverlay = { from: target.base, covers: isHarness };
    return {
      isHarness,
      at: (commit, ...more) =>
        withCleanTree(options, { ...target, commit, overlays: [harness, ...more] }, async (tree) =>
          (await isFile(path.join(tree.repoDir, ...target.test.split("/"))))
            ? {
                outcome: await runIn(tree, target, setup, command),
                harnessChanged: tree.overlaid.length > 0,
              }
            : null,
        ).catch((error: unknown) => {
          if (!(error instanceof LinkLeadsOutError)) throw error;
          options.log.event("claim.refused", { reason: "link-leads-out", link: error.link });
          return {
            outcome: { kind: "infra-error" as const, detail: error.message },
            harnessChanged: false,
          };
        }),
    };
  };
}

/**
 * Builds the runner that checks a `fixed` claim by running the test it names.
 *
 * Invariants:
 * - The invariants of {@link createTestRuns} hold for every run.
 * - When the pull request changes what decides how tests run, a result other
 *   than a pass says nothing about the claim.
 * - A test that fails on the base too says nothing about the claim either.
 * - A pass counts only when the same test failed without the fix: on the
 *   commit the fix started from, with the test files of the claimed commit
 *   on top. A file the runner reports as failed to load there counts as
 *   failed. A runner that did not start, or that names neither the test nor
 *   its file, leaves it untold.
 */
export function createClaimTestRunner(options: ClaimTestOptions): RunClaimedTest {
  const { log } = options;
  const runsOf = createTestRuns(options);

  return async (claim) => {
    const runs = runsOf(claim);
    if (runs === null) {
      log.event("claim.not-run", { reason: "no-command", repo: claim.workspace.repo.slug });
      return { kind: "not-run" };
    }
    const isTest = pathMatcher(options.settingsFor(claim.workspace.repo).testPaths);
    const testFiles: TreeOverlay = {
      from: claim.sha,
      covers: (file) => file === claim.test || (isTest(file) && !runs.isHarness(file)),
    };
    const runAt = async (commit: string, ...more: TreeOverlay[]): Promise<RunOutcome | null> =>
      (await runs.at(commit, ...more))?.outcome ?? null;
    /** Whether the test, as the fixer left it, fails on the code the fix started from. */
    const failsWithoutFix = async (): Promise<boolean | null> => {
      const old = await runAt(claim.startHead, testFiles);
      if (old?.kind === "passed") return false;
      if (old?.kind !== "failed" && !(old?.kind === "not-found" && old.fileFailed)) return null;
      // A test that passes on the base came with a merge of it and shows nothing about the fix,
      // unless the pull request had the test too and had broken it.
      if ((await runAt(claim.base))?.kind !== "passed") return true;
      return (await runAt(claim.startHead))?.kind === "failed";
    };

    const claimed = await runs.at(claim.sha);
    if (claimed === null) return { kind: "not-found" };
    const { outcome: run, harnessChanged } = claimed;
    if (run.kind === "passed") return { ...run, failedBefore: await failsWithoutFix() };
    if (run.kind === "infra-error" || run.kind === "not-run") return run;
    if (harnessChanged) {
      return { kind: "infra-error", detail: "the pull request changes what runs its tests" };
    }
    if (run.kind === "not-found") return { kind: "not-found" };
    return (await runAt(claim.base))?.kind === "failed"
      ? { kind: "infra-error", detail: "the test fails on the base branch too" }
      : run;
  };
}
