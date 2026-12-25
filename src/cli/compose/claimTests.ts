import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Logger, TwoPhaseResourceTracker } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { FixClaimObservation } from "../../pipeline/protocol/claims.js";
import { buildChildEnv, jobDirsUnder } from "../../runners/process/envPolicy.js";
import { gitSafetyFilesUnder } from "../../runners/process/gitSafety.js";
import { withTrackedProcess } from "../../runners/process/tracked.js";
import type { TrackedSpawnDeps } from "../../runners/process/tracked.js";
import { killReasonOf } from "../../runners/types.js";
import type { ProcessHost } from "../../runners/types.js";
import { parseDuration } from "../../util/duration.js";
import { withCleanTree } from "../../workspace/cleanTree.js";
import type { CleanTree, TreeOverlay } from "../../workspace/cleanTree.js";
import type { GitRunner } from "../../workspace/git.js";
import { pathMatcher } from "../../workspace/glob.js";
import type { WorkRootLayout } from "../../workspace/paths.js";
import type { CommitIdentity } from "../../workspace/types.js";
import type { ClaimedTest, RunClaimedTest } from "./checkouts.js";
import { fileFailed, parseReport, testsNamed } from "./testReport.js";
import type { ReportFormat } from "./testReport.js";

type Observed = FixClaimObservation["run"];
/** How one run of the test ended, and whether the runner reported its file as failed to load. */
type RunOutcome =
  | Exclude<Observed, { kind: "passed" | "not-found" }>
  | { readonly kind: "passed"; readonly testsRun: number }
  | { readonly kind: "not-found"; readonly fileFailed: boolean };

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const LEDGER_SLACK_MS = 3_600_000;
/** A directory with one of these is a package of its own: its tests are run from there. */
const PACKAGE_MARKERS = [
  ...["package.json", "pyproject.toml", "setup.cfg", "setup.py", "go.mod", "Cargo.toml"],
  ...["pom.xml", "build.gradle", "build.gradle.kts", "Gemfile", "composer.json", "mix.exs"],
];

/** One command the operator configured. */
export interface HostCommand {
  readonly name: string;
  /** The executable and its arguments. Never assembled from anything a pull request holds. */
  readonly run: readonly string[];
  readonly timeoutMs: number;
}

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

/** What {@link createClaimTestRunner} needs. */
export interface ClaimTestOptions {
  readonly git: GitRunner;
  readonly layout: Pick<WorkRootLayout, "root" | "jobs">;
  readonly tracker: TwoPhaseResourceTracker;
  readonly processHost: ProcessHost;
  readonly inspect?: TrackedSpawnDeps["inspect"];
  readonly hostname: string;
  /** The host's environment. A command sees only what the child allowlist lets through. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly identity: CommitIdentity;
  readonly log: Logger;
  settingsFor(repo: RepoRef): ClaimSettings;
  /** Default: `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/** The test's own name, without the groups a runner prints before it. */
const ownName = (name: string): string => name.split(/\s+[>›]\s+/u).at(-1) ?? name;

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

async function readReport(file: string): Promise<string | null> {
  const found = await stat(file).catch(() => null);
  if (found?.isFile() !== true || found.size > MAX_REPORT_BYTES) return null;
  return readFile(file, "utf8");
}

/**
 * Builds the runner that checks a `fixed` claim by running the test it names.
 *
 * Invariants:
 * - Only the named test's result counts, as the runner's own report file
 *   states it. Not the exit code, not the console output, not other tests.
 * - What decides how tests run (`harnessPaths`) is the base branch's, not the
 *   pull request's. When the pull request changes any of it, a result other
 *   than a pass says nothing about the claim.
 * - A test that fails on the base too says nothing about the claim either.
 * - A pass counts only when the same test failed without the fix: on the
 *   commit the fix started from, with the test files of the claimed commit
 *   on top. A file the runner reports as failed to load there counts as
 *   failed. A runner that did not start, or that names neither the test nor
 *   its file, leaves it untold.
 * - The command is the operator's. The claim fills placeholders only.
 * - It runs in a clean tree (see `withCleanTree`), with the agents'
 *   environment allowlist and no agent key, under a time limit, and its
 *   whole process tree is gone before this resolves.
 *
 * The code under test is the pull request's and runs with the account of the
 * worker, so a pass is evidence and not proof.
 */
export function createClaimTestRunner(options: ClaimTestOptions): RunClaimedTest {
  const { log } = options;
  const platform = options.platform ?? process.platform;

  /** Runs one command to its end. True or false: it finished, with that success. Null: it did not. */
  const runOne = (
    command: HostCommand,
    cwd: string,
    env: Readonly<Record<string, string>>,
    claim: ClaimedTest,
  ): Promise<boolean | null> => {
    const [file, ...args] = command.run;
    if (file === undefined) throw new TypeError(`"${command.name}" has no command`);
    return withTrackedProcess(
      {
        ...{ host: options.processHost, ledger: options.tracker, hostName: options.hostname, log },
        ...(options.inspect === undefined ? {} : { inspect: options.inspect }),
      },
      {
        ...{ command: file, args, cwd, env, signal: claim.signal },
        limits: {
          wallClockMs: command.timeoutMs,
          maxStdoutBytes: MAX_OUTPUT_BYTES,
          maxStderrBytes: MAX_OUTPUT_BYTES,
        },
      },
      {
        owner: { kind: "job", id: claim.jobId },
        expiresAt: new Date(Date.now() + command.timeoutMs + LEDGER_SLACK_MS),
      },
      async (child) => {
        // Output is progress: without it a long run looks like a job that hangs. It is not a result.
        const progress = (): void => claim.onActivity?.();
        child.onStdoutLine(progress);
        child.onStderrLine(progress);
        const exit = await child.exited;
        claim.signal.throwIfAborted();
        const finished = exit.launchError === undefined && killReasonOf(exit) === "none";
        log.event("claim.command", {
          ...{ command: command.name, finished, exit_code: exit.exitCode },
          duration_ms: exit.durationMs,
        });
        return finished ? exit.exitCode === 0 : null;
      },
    );
  };

  const runIn = async (
    tree: CleanTree,
    claim: ClaimedTest,
    setup: readonly HostCommand[],
    command: ClaimTestCommand,
  ): Promise<RunOutcome> => {
    const broken = (detail: string): RunOutcome => ({ kind: "infra-error", detail });
    const dirs = jobDirsUnder(tree.scratchDir);
    for (const dir of [dirs.home, dirs.tmp, dirs.cache]) await mkdir(dir, { recursive: true });
    const gitSafety = gitSafetyFilesUnder(tree.hostDir, options.identity);
    await mkdir(gitSafety.hooksDir, { recursive: true });
    await writeFile(gitSafety.globalConfig, "");
    const { env } = buildChildEnv({
      plan: { inherit: [], set: { CI: "true" }, strip: [] },
      auth: { mode: "api-key" },
      ...{ hostEnv: options.hostEnv, platform, dirs, gitSafety },
    });
    for (const step of setup) {
      if ((await runOne(step, tree.repoDir, env, claim)) !== true) {
        return broken(`the setup command "${step.name}" failed`);
      }
    }
    const root = await packageRootOf(tree.repoDir, claim.test);
    const report = path.join(tree.scratchDir, `report-${randomUUID()}`);
    const file = root === "" ? claim.test : claim.test.slice(root.length + 1);
    const run = fillCommand(command.run, { file, name: claim.testName, report }, platform);
    if (run === null) return broken("the test's name cannot be passed to a command");
    if ((await runOne({ ...command, run }, path.join(tree.repoDir, root), env, claim)) === null) {
      return broken("the test did not finish");
    }
    const text = await readReport(report);
    const tests = text === null ? null : parseReport(command.report, text);
    if (tests === null) return broken("the test runner wrote no readable report");
    const ran = testsNamed(tests, claim.testName, file).filter(
      (test) => test.outcome !== "skipped",
    );
    if (ran.length === 0) return { kind: "not-found", fileFailed: fileFailed(tests, file) };
    const failed = ran.some((test) => test.outcome === "failed");
    return { kind: failed ? "failed" : "passed", testsRun: ran.length };
  };

  return async (claim) => {
    const { setup, tests, harnessPaths, testPaths } = options.settingsFor(claim.workspace.repo);
    const command = tests.find(({ files }) => pathMatcher(files)(claim.test));
    if (command === undefined) {
      log.event("claim.not-run", { reason: "no-command", repo: claim.workspace.repo.slug });
      return { kind: "not-run" };
    }
    const matchesHarness = pathMatcher(harnessPaths);
    const isTest = pathMatcher(testPaths);
    const isHarness = (file: string): boolean => file !== claim.test && matchesHarness(file);
    const harness: TreeOverlay = { from: claim.base, covers: isHarness };
    const testFiles: TreeOverlay = {
      from: claim.sha,
      covers: (file) => file === claim.test || (isTest(file) && !isHarness(file)),
    };
    let harnessChanged = false;
    /** Runs the test in the files of `commit`, with the base branch's harness; null without that file. */
    const runAt = (commit: string, ...more: TreeOverlay[]): Promise<RunOutcome | null> =>
      withCleanTree(options, { ...claim, commit, overlays: [harness, ...more] }, async (tree) => {
        if (commit === claim.sha) harnessChanged = tree.overlaid.length > 0;
        const exists = await isFile(path.join(tree.repoDir, ...claim.test.split("/")));
        return exists ? runIn(tree, claim, setup, command) : null;
      });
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

    const run = await runAt(claim.sha);
    if (run === null) return { kind: "not-found" };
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
