import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { RepoRef } from "../../forge/types.js";
import type {
  CheckObstacle,
  CheckRun,
  CommandTests,
  ProvingTest,
} from "../../pipeline/handlers/fixPorts.js";
import { parseDuration } from "../../util/duration.js";
import { prepare, withCheckCopy } from "./checkCopy.js";
import type { CheckCommand, CheckCopyDeps, CheckedCommit } from "./checkCopy.js";
import { bytes } from "./host.js";
import type { HostCommand } from "./hostCommands.js";
import { ComposeError } from "./runtime.js";
import { areProved, failedTests, failedTwice, judgeTests, named } from "./testComparison.js";
import type { CommandRun, FailedTwice } from "./testComparison.js";

/** What is run before a fix is pushed to one repository. */
export interface FixCheckSettings {
  /** Preparation, such as installing dependencies. A failure says nothing about the fix. */
  readonly setup: readonly HostCommand[];
  readonly commands: readonly CheckCommand[];
  /** The most output of a failed command that is kept for the fixer, in characters. The end is kept. */
  readonly maxOutputChars: number;
  /** The most time for a second run of a failed command, and again for the run without the fix; each with its setup. */
  readonly recheckMs: number;
  /** What becomes of a fix when only tests fail that fail without it too. */
  readonly knownFailures: "push" | "wait";
}

/**
 * The checks of a repository (`checks.commands`); none when `fix.verify_checks` is off.
 *
 * @throws {ComposeError} for a repository that is not configured on this
 * code host: "no checks" would let its push go out unchecked.
 */
export function fixChecksFor(config: HailConfig, repo: RepoRef): FixCheckSettings {
  const found = configFor(config, repo.slug);
  if (found?.forge !== repo.forgeId) {
    throw new ComposeError(
      `no checks are known for ${repo.slug}: it is not configured on this forge`,
    );
  }
  const { setup, commands, failure_log_limit, recheck_timeout, known_failures } = found.checks;
  if (!found.fix.verify_checks) {
    return {
      ...{ setup: [], commands: [], maxOutputChars: 0, recheckMs: 0 },
      knownFailures: known_failures,
    };
  }
  const host = ({ name, run, timeout }: (typeof setup)[number]): HostCommand => ({
    ...{ name, run, timeoutMs: parseDuration(timeout) },
  });
  return {
    setup: setup.map(host),
    commands: commands.map(({ report, ...command }) => ({
      ...host(command),
      ...(report === undefined ? {} : { report }),
    })),
    maxOutputChars: bytes(failure_log_limit),
    recheckMs: parseDuration(recheck_timeout),
    knownFailures: known_failures,
  };
}

/** One commit to check, and the tests that are said to prove it. */
export interface CheckRequest extends CheckedCommit {
  readonly proofs: readonly ProvingTest[];
  /**
   * The commit a command that failed is compared with. Absent: the one the
   * checkout began at. For a merge of the base it is the merged commit of the
   * base, so that a base that fails by itself is told apart.
   */
  readonly compareWith?: string;
}

/** Runs the repository's checks on one commit. */
export type RunFixChecks = (request: CheckRequest) => Promise<CheckRun>;

/** What {@link createFixChecks} needs. */
export interface FixCheckOptions extends CheckCopyDeps {
  settingsFor(repo: RepoRef): FixCheckSettings;
}

/** A command that failed in two copies of the commit with the fix. */
interface Suspect {
  readonly index: number;
  readonly output: string;
  readonly first: CommandRun;
  readonly again: CommandRun;
  /** Null: the reports do not explain the failures. */
  readonly twice: FailedTwice | null;
}

/** What one run of everything on the commit with the fix gave. */
interface Attempt {
  /** The answer, or the place of a command that failed for the first time. */
  readonly end: CheckRun | number;
  /** The command that was run again and failed again. Whose failure that is comes before `end`. */
  readonly suspect?: Suspect;
}

/**
 * Builds the runner of `checks.commands`.
 *
 * Invariants:
 * - The commands are the operator's, as argument lists. Nothing of a pull
 *   request is part of one.
 * - They run on a clean copy of the commit a push would send, so what the
 *   agent left uncommitted, ignored or running cannot change the answer, and
 *   a command cannot change what is pushed.
 * - They get the agents' environment allowlist and no credential, a time
 *   limit each, and are gone with their directory before this resolves. A
 *   command that could not be ended keeps its directory.
 * - `failed` is only a command that ran to its end and said so twice, and
 *   that passes on the commit the round started from, or fails there in other
 *   tests (`judgeTests`). One that passes the second time is unstable and
 *   holds nothing back.
 * - A command that fails there too lets the fix through only when its reports
 *   tell the tests apart, every failing test fails there as well, the test of
 *   every fix ran and passed, and the repository wants it. Every command after
 *   it has run by then. Otherwise it is `not-the-fix` or `held`.
 * - Every one of these runs has a clean copy of its own, with its own setup:
 *   what a failed run left behind or repaired never makes the next one pass,
 *   and a fix that changes the dependencies is compared with the old ones.
 * - Nothing runs beside anything else, and a copy is gone before the next one
 *   is made: load makes unreliable tests fail.
 * - One that did not start or was stopped, a failed setup, and a commit with
 *   a link that leads out of the copy, are `unknown`; where that keeps the
 *   comparison from an answer, the run is `undecided`. Neither is ever taken
 *   for a failure of the fix.
 * - A second run has the time `recheckMs` for its setup and every command up
 *   to the failed one, and so has a run without the fix. There are at most as
 *   many of each as there are commands.
 */
export function createFixChecks(options: FixCheckOptions): RunFixChecks {
  return async ({ proofs, compareWith, ...request }) => {
    const { workspace } = request;
    const { setup, commands, maxOutputChars, recheckMs, knownFailures } = options.settingsFor(
      workspace.repo,
    );
    const [first] = [...setup, ...commands];
    if (commands.length === 0 || first === undefined) return { kind: "none" };
    const limits = { maxOutputChars, compareMs: recheckMs };
    const undecided = (name: string, at: string, why: CheckObstacle): CheckRun => ({
      ...{ kind: "undecided", name, obstacle: { name: at, why } },
    });

    const unstable: string[] = [];
    /** The tests that failed in the first run of an unstable command, where its report names them. */
    const unstableTests: CommandTests[] = [];
    /** What is known to fail without the fix too, by the place of the command. */
    const old = new Map<number, CommandTests>();
    /** What fails only now and then with the fix and did not fail without it. */
    const unreliable = new Map<number, CommandTests>();
    /** Every run on the commit with the fix, by the place of the command. */
    const runs = commands.map((): CommandRun[] => []);

    /** The second run of a command that failed. Resolves with the answer, or null to go on. */
    const failedAgain = (
      index: number,
      before: CommandRun,
      again: CommandRun & { readonly output: string },
    ): { readonly suspect?: Suspect; readonly end: CheckRun | null } => {
      const name = commands[index]?.name ?? "";
      const twice = failedTwice(before, again);
      // Each test passed once on this commit, and still the command failed twice: nobody knows why.
      if (twice?.failing.size === 0) return { end: undecided(name, name, "tests-unstable") };
      // The commands after it matter only when this one may turn out not to be the fix's fault.
      const end: CheckRun | null = twice === null ? { kind: "not-the-fix", name } : null;
      return { suspect: { index, output: again.output, first: before, again, twice }, end };
    };

    /**
     * One run of everything in a new copy of the fix. `doubt` is the command
     * that failed in the copy before.
     */
    const attempt = (doubt: { readonly index: number; readonly run: CommandRun } | null) => {
      const doubted = doubt === null ? undefined : commands[doubt.index]?.name;
      const refused: Attempt = {
        end: { kind: "unknown", name: first.name, why: "link-leads-out" },
      };
      return withCheckCopy<Attempt & { readonly failed?: CommandRun }>(
        ...([options, request, limits, refused] as const),
        async ({ run, compare }) => {
          const obstacle = await prepare(setup, (command) =>
            doubt === null ? run(command, "fix.check") : compare(command, "fix.check.again"),
          );
          if (obstacle !== null) {
            const { name, why } = obstacle;
            const end: CheckRun =
              doubted === undefined
                ? { kind: "unknown", name, why }
                : undecided(doubted, name, why);
            return { end };
          }
          let suspect: Suspect | undefined;
          const answer = (end: CheckRun | number) => ({
            end,
            ...(suspect === undefined ? {} : { suspect }),
          });
          for (const [index, command] of commands.entries()) {
            const { name } = command;
            if (doubt === null || doubted === undefined || index > doubt.index) {
              const ran = await run(command, "fix.check");
              const { end } = ran;
              runs[index]?.push(ran);
              if (end === "failed") return { ...answer(index), failed: ran };
              if (end !== "passed") return answer({ kind: "unknown", name, why: end });
              continue;
            }
            const ran = await compare(command, "fix.check.again");
            runs[index]?.push(ran);
            const failed = ran.end === "failed";
            if (!failed && ran.end !== "passed") return answer(undecided(doubted, name, ran.end));
            if (index < doubt.index) {
              // It passed on this commit before, and the doubted one may need what it makes.
              if (failed && !old.has(index)) return answer(undecided(doubted, name, "unstable"));
            } else if (failed) {
              const again = failedAgain(index, doubt.run, ran);
              ({ suspect } = again);
              if (again.end !== null) return answer(again.end);
            } else {
              unstable.push(name);
              const tests = named(failedTests(doubt.run));
              if (tests.count > 0) unstableTests.push({ command: name, ...tests });
              options.log.event("fix.check.unstable", { command: name });
            }
          }
          return answer({ kind: "passed" });
        },
      );
    };

    /** Runs the command that failed twice without the fix. Resolves with the answer, or null to go on. */
    const withoutFix = (suspect: Suspect): Promise<CheckRun | null> => {
      const { index, output, twice } = suspect;
      const name = commands[index]?.name ?? "";
      const itsFault = (besides: readonly string[]): CheckRun => {
        const others = [...besides, ...(twice?.unstable.values() ?? [])];
        const known = [...old.values()];
        const count = known.reduce((sum, one) => sum + one.count, others.length);
        const { names } = named([...known.flatMap((one) => one.names), ...others]);
        return {
          ...{ kind: "failed", name, output },
          ...(unstable.length === 0 ? {} : { unstable }),
          ...(count === 0 ? {} : { notItsFault: { names, count } }),
        };
      };
      const at = { ...request, commit: compareWith ?? workspace.headSha };
      const refused = undecided(name, first.name, "link-leads-out");
      return withCheckCopy<CheckRun | null>(options, at, limits, refused, async ({ compare }) => {
        const without = (command: CheckCommand) => compare(command, "fix.check.without");
        const obstacle = await prepare(setup, without);
        if (obstacle !== null) return undecided(name, obstacle.name, obstacle.why);
        // Those before it too: a test may need what an earlier command builds.
        for (const [place, command] of commands.slice(0, index + 1).entries()) {
          const ran = await without(command);
          const { end } = ran;
          if (end !== "passed" && end !== "failed") return undecided(name, command.name, end);
          if (place < index) continue;
          if (end === "passed") return itsFault([]);
          const judged = judgeTests(suspect.first, suspect.again, ran);
          switch (judged.kind) {
            case "the-fix":
              return itsFault(judged.old);
            case "missing":
              return undecided(name, name, "tests-missing");
            case "unclear":
              return command.report === undefined
                ? { kind: "not-the-fix", name }
                : undecided(name, name, "tests-unclear");
            case "old": {
              const failures = { command: name, ...named(judged.old) };
              old.set(index, failures);
              if (judged.unreliable !== undefined) {
                unreliable.set(index, { command: name, ...named(judged.unreliable) });
              }
              options.log.event("fix.check.old", { command: name, tests: failures.count });
            }
          }
        }
        return null;
      });
    };

    let doubt: { readonly index: number; readonly run: CommandRun } | null = null;
    for (;;) {
      const { end, suspect, failed }: Attempt & { failed?: CommandRun } = await attempt(doubt);
      const blamed: CheckRun | null = suspect === undefined ? null : await withoutFix(suspect);
      if (blamed !== null) return blamed;
      // Each new copy gets past the command that failed in the one before, or gives the answer.
      if (typeof end === "number") {
        doubt = { index: end, run: failed ?? { code: null, report: null } };
        continue;
      }
      if (end.kind !== "passed") return end;
      const known = [...old.values()];
      if (known.length > 0) {
        if (knownFailures === "wait") return { kind: "held", why: "wait", old: known };
        if (!areProved(proofs, runs)) return { kind: "held", why: "unproven", old: known };
      }
      return {
        ...end,
        ...(unstable.length === 0 ? {} : { unstable }),
        ...(unstableTests.length === 0 ? {} : { unstableTests }),
        ...(known.length === 0 ? {} : { old: known }),
        ...(unreliable.size === 0 ? {} : { unreliable: [...unreliable.values()] }),
      };
    }
  };
}
