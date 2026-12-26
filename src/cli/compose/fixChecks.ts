import { stripVTControlCharacters } from "node:util";

import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { CheckRun } from "../../pipeline/handlers/fixPorts.js";
import { parseDuration } from "../../util/duration.js";
import { LinkLeadsOutError, withCleanTree } from "../../workspace/cleanTree.js";
import type { CleanTreeDeps } from "../../workspace/cleanTree.js";
import type { Workspace } from "../../workspace/types.js";
import { bytes } from "./host.js";
import { commandEnv, runHostCommand } from "./hostCommands.js";
import type { HostCommand, HostCommandDeps } from "./hostCommands.js";
import { ComposeError } from "./runtime.js";

/** What is run before a fix is pushed to one repository. */
export interface FixCheckSettings {
  /** Preparation, such as installing dependencies. A failure says nothing about the fix. */
  readonly setup: readonly HostCommand[];
  readonly commands: readonly HostCommand[];
  /** The most output of a failed command that is kept for the fixer, in characters. The end is kept. */
  readonly maxOutputChars: number;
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
  if (!found.fix.verify_checks) return { setup: [], commands: [], maxOutputChars: 0 };
  const { setup, commands, failure_log_limit } = found.checks;
  const host = ({ name, run, timeout }: (typeof commands)[number]): HostCommand => ({
    ...{ name, run, timeoutMs: parseDuration(timeout) },
  });
  return {
    setup: setup.map(host),
    commands: commands.map(host),
    maxOutputChars: bytes(failure_log_limit),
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
 * - `failed` is only a command that ran to its end and said so. One that did
 *   not start or was stopped, a failed setup, and a commit with a link that
 *   leads out of the copy, are `unknown`.
 */
export function createFixChecks(options: FixCheckOptions): RunFixChecks {
  return async ({ workspace, commit, jobId, signal, onActivity }) => {
    const { setup, commands, maxOutputChars } = options.settingsFor(workspace.repo);
    const [first] = [...setup, ...commands];
    if (commands.length === 0 || first === undefined) return { kind: "none" };
    return withCleanTree<CheckRun>(options, { workspace, commit, jobId, signal }, async (tree) => {
      const env = await commandEnv(options, tree);
      const steps = [
        ...setup.map((command) => ({ command, isSetup: true })),
        ...commands.map((command) => ({ command, isSetup: false })),
      ];
      for (const { command, isSetup } of steps) {
        const { name } = command;
        let output = "";
        const end = await runHostCommand(options, command, {
          ...{ cwd: tree.repoDir, env, jobId, signal, event: "fix.check", onLeft: tree.leave },
          onLine: (line) => {
            onActivity?.();
            output = `${output}${stripVTControlCharacters(line)}\n`;
            // Cut only now and then: a cut per line would copy the whole tail each time.
            if (output.length > 2 * maxOutputChars) output = lastLines(output, maxOutputChars);
          },
        });
        if (end === "passed") continue;
        if (end === "failed" && !isSetup) {
          return { kind: "failed", name, output: lastLines(output, maxOutputChars) };
        }
        const why = end === "failed" ? "setup-failed" : end;
        return { kind: "unknown", name, why };
      }
      return { kind: "passed" };
    }).catch((error: unknown): CheckRun => {
      if (!(error instanceof LinkLeadsOutError)) throw error;
      options.log.event("fix.check.refused", { reason: "link-leads-out", link: error.link });
      return { kind: "unknown", name: first.name, why: "link-leads-out" };
    });
  };
}
