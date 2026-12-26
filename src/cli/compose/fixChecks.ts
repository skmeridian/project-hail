import { stripVTControlCharacters } from "node:util";

import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { CheckObstacle, CheckRun } from "../../pipeline/handlers/fixPorts.js";
import { parseDuration } from "../../util/duration.js";
import { LinkLeadsOutError, withCleanTree } from "../../workspace/cleanTree.js";
import type { CleanTreeDeps } from "../../workspace/cleanTree.js";
import type { Workspace } from "../../workspace/types.js";
import { bytes } from "./host.js";
import { commandEnv, runHostCommand } from "./hostCommands.js";
import type { CommandEnd, HostCommand, HostCommandDeps } from "./hostCommands.js";
import { ComposeError } from "./runtime.js";

/** What is run before a fix is pushed to one repository. */
export interface FixCheckSettings {
  /** Preparation, such as installing dependencies. A failure says nothing about the fix. */
  readonly setup: readonly HostCommand[];
  readonly commands: readonly HostCommand[];
  /** The most output of a failed command that is kept for the fixer, in characters. The end is kept. */
  readonly maxOutputChars: number;
  /** The most time for finding out whose failure it is: second runs and the run without the fix together. */
  readonly recheckMs: number;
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
  if (!found.fix.verify_checks) {
    return { setup: [], commands: [], maxOutputChars: 0, recheckMs: 0 };
  }
  const { setup, commands, failure_log_limit, recheck_timeout } = found.checks;
  const host = ({ name, run, timeout }: (typeof commands)[number]): HostCommand => ({
    ...{ name, run, timeoutMs: parseDuration(timeout) },
  });
  return {
    setup: setup.map(host),
    commands: commands.map(host),
    maxOutputChars: bytes(failure_log_limit),
    recheckMs: parseDuration(recheck_timeout),
  };
}

/**
 * The last whole lines of `text` that fit. A line is never cut: half a
 * credential would no longer be recognised by the redaction that follows.
 */
function lastLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const from = text.indexOf("\n", text.length - max - 1);
  return from === -1 ? "" : text.slice(from + 1);
}

/** One commit to check. */
export interface CheckRequest {
  readonly workspace: Workspace;
  readonly commit: string;
  readonly jobId: string;
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
}

/** Runs the repository's checks on one commit. */
export type RunFixChecks = (request: CheckRequest) => Promise<CheckRun>;

/** What {@link createFixChecks} needs. */
export interface FixCheckOptions extends HostCommandDeps, CleanTreeDeps {
  readonly tracker: HostCommandDeps["tracker"];
  settingsFor(repo: RepoRef): FixCheckSettings;
}

/** Runs one command in the copy it was made for. */
type RunInCopy = (
  command: HostCommand,
  event: "fix.check" | "fix.check.again" | "fix.check.without",
  timeoutMs?: number,
) => Promise<{ readonly end: CommandEnd; readonly output: string }>;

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
 *   that passes on the commit the round started from. A command that fails
 *   there too is `not-the-fix`, and one that passes the second time is
 *   unstable and holds nothing back.
 * - Every one of these runs has a clean copy of its own, with its own setup:
 *   what a failed run left behind or repaired never makes the next one pass,
 *   and a fix that changes the dependencies is compared with the old ones.
 * - Nothing runs beside anything else, and a copy is gone before the next one
 *   is made: load makes unreliable tests fail.
 * - One that did not start or was stopped, a failed setup, and a commit with
 *   a link that leads out of the copy, are `unknown`; where that keeps the
 *   comparison from an answer, the run is `undecided`. Neither is ever taken
 *   for a failure of the fix.
 * - The second runs and the run without the fix have one time limit
 *   together (`recheckMs`).
 */
export function createFixChecks(options: FixCheckOptions): RunFixChecks {
  const now = (): number => options.clock.now().getTime();
  return async ({ workspace, commit, jobId, signal, onActivity }) => {
    const { setup, commands, maxOutputChars, recheckMs } = options.settingsFor(workspace.repo);
    const [first] = [...setup, ...commands];
    if (commands.length === 0 || first === undefined) return { kind: "none" };

    /** Hands `use` a new copy of a commit. A commit whose files lead out of the copy gives `refused`. */
    const inCopy = <T>(of: string, refused: T, use: (run: RunInCopy) => Promise<T>): Promise<T> =>
      withCleanTree<T>(options, { workspace, commit: of, jobId, signal }, async (tree) => {
        const env = await commandEnv(options, tree);
        return use(async (command, event, timeoutMs = command.timeoutMs) => {
          let output = "";
          const limited = { ...command, timeoutMs };
          const end = await runHostCommand(options, limited, {
            ...{ cwd: tree.repoDir, env, jobId, signal, event, onLeft: tree.leave },
            onLine: (line) => {
              onActivity?.();
              output = `${output}${stripVTControlCharacters(line)}\n`;
              // Cut only now and then: a cut per line would copy the whole tail each time.
              if (output.length > 2 * maxOutputChars) output = lastLines(output, maxOutputChars);
            },
          });
          return { end, output: lastLines(output, maxOutputChars) };
        });
      }).catch((error: unknown): T => {
        if (!(error instanceof LinkLeadsOutError)) throw error;
        options.log.event("fix.check.refused", { reason: "link-leads-out", link: error.link });
        return refused;
      });

    let left = recheckMs;
    /** Runs a command within what is left of the time for a comparison. */
    const compare = async (
      run: RunInCopy,
      command: HostCommand,
      event: "fix.check.again" | "fix.check.without",
    ): Promise<{ end: CommandEnd | "out-of-time"; output: string }> => {
      if (left <= 0) return { end: "out-of-time", output: "" };
      const from = now();
      const ran = await run(command, event, Math.min(command.timeoutMs, left));
      left -= now() - from;
      return ran.end === "stopped" && left <= 0 ? { ...ran, end: "out-of-time" } : ran;
    };

    const undecided = (name: string, at: string, why: CheckObstacle): CheckRun => ({
      ...{ kind: "undecided", name, obstacle: { name: at, why } },
    });
    /** Runs the setup in a new copy. Resolves with the command that kept it from being ready, or null. */
    const prepare = async (
      runOne: (command: HostCommand) => Promise<{ readonly end: CommandEnd | "out-of-time" }>,
    ): Promise<{ readonly name: string; readonly why: CheckObstacle } | null> => {
      for (const command of setup) {
        const { end } = await runOne(command);
        if (end !== "passed") {
          return { name: command.name, why: end === "failed" ? "setup-failed" : end };
        }
      }
      return null;
    };

    const unstable: string[] = [];
    /**
     * One run of everything in a new copy of the fix. `suspect` is the place
     * of the command that failed in the copy before. Resolves with the place
     * of a command that failed for the first time, or with the answer.
     */
    const attempt = (suspect: number): Promise<CheckRun | number> => {
      const refused: CheckRun = { kind: "unknown", name: first.name, why: "link-leads-out" };
      const doubted = commands[suspect]?.name;
      return inCopy<CheckRun | number>(commit, refused, async (run) => {
        const again = (command: HostCommand) => compare(run, command, "fix.check.again");
        const obstacle = await prepare(
          doubted === undefined ? (command) => run(command, "fix.check") : again,
        );
        if (obstacle !== null) {
          const { name, why } = obstacle;
          return doubted === undefined
            ? { kind: "unknown", name, why }
            : undecided(doubted, name, why);
        }
        for (const [index, command] of commands.entries()) {
          const { name } = command;
          if (doubted === undefined || index > suspect) {
            const { end } = await run(command, "fix.check");
            if (end === "failed") return index;
            if (end !== "passed") return { kind: "unknown", name, why: end };
            continue;
          }
          const { end, output } = await again(command);
          if (end === "failed") {
            // An earlier one passed on this commit before, and the suspect may need what it makes.
            return index === suspect
              ? { kind: "failed", name, output }
              : undecided(doubted, name, "unstable");
          }
          if (end !== "passed") return undecided(doubted, name, end);
          if (index < suspect) continue;
          unstable.push(name);
          options.log.event("fix.check.unstable", { command: name });
        }
        return { kind: "passed" };
      });
    };

    let suspect = -1;
    let withFix = await attempt(suspect);
    // Each new copy gets past the command that failed in the one before, or gives the answer.
    while (typeof withFix === "number") {
      suspect = withFix;
      withFix = await attempt(suspect);
    }
    const named = unstable.length === 0 ? {} : { unstable };
    if (withFix.kind === "passed") return { ...withFix, ...named };
    if (withFix.kind !== "failed") return withFix;

    const failed = withFix;
    const { name } = failed;
    const refused = undecided(name, first.name, "link-leads-out");
    return inCopy<CheckRun>(workspace.headSha, refused, async (run) => {
      const without = (command: HostCommand) => compare(run, command, "fix.check.without");
      const obstacle = await prepare(without);
      if (obstacle !== null) return undecided(name, obstacle.name, obstacle.why);
      // Those before it too: a test may need what an earlier command builds.
      for (const [index, command] of commands.slice(0, suspect + 1).entries()) {
        const { end } = await without(command);
        if (end !== "passed" && end !== "failed") return undecided(name, command.name, end);
        if (index === suspect && end === "failed") return { kind: "not-the-fix", name };
      }
      return { ...failed, ...named };
    });
  };
}
