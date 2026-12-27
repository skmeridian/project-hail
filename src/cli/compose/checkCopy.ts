import { randomUUID } from "node:crypto";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import type { CheckObstacle } from "../../pipeline/handlers/fixPorts.js";
import { LinkLeadsOutError, withCleanTree } from "../../workspace/cleanTree.js";
import type { CleanTreeDeps } from "../../workspace/cleanTree.js";
import type { Workspace } from "../../workspace/types.js";
import { commandEnv, runHostCommand } from "./hostCommands.js";
import type { CommandEnd, HostCommand, HostCommandDeps } from "./hostCommands.js";
import { readReport } from "./reportFile.js";
import { withoutCopy } from "./testComparison.js";
import type { CommandRun } from "./testComparison.js";
import type { ReportFormat } from "./testReport.js";

/** A command of `checks.commands`. */
export interface CheckCommand extends HostCommand {
  /** The format of the report it writes to the file in place of `{report}`. */
  readonly report?: ReportFormat;
}

/** What {@link withCheckCopy} needs. */
export interface CheckCopyDeps extends HostCommandDeps, CleanTreeDeps {
  readonly tracker: HostCommandDeps["tracker"];
}

/** One commit to check. */
export interface CheckedCommit {
  readonly workspace: Workspace;
  readonly commit: string;
  readonly jobId: string;
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
}

/** Which run of a command it is, as the log names it. */
export type CheckEvent = "fix.check" | "fix.check.again" | "fix.check.without";

/** How a command ended in a copy, and what is left of it. */
export interface CheckEnd extends CommandRun {
  readonly end: CommandEnd | "out-of-time";
  readonly output: string;
}

/** A clean copy of a commit to run commands in. */
export interface CheckCopy {
  run(this: void, command: CheckCommand, event: CheckEvent): Promise<CheckEnd>;
  /** Runs it within what is left of the copy's time for a comparison. */
  compare(this: void, command: CheckCommand, event: CheckEvent): Promise<CheckEnd>;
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

/** Runs `setup`. Resolves with the command that kept the copy from being ready, or null. */
export async function prepare(
  setup: readonly HostCommand[],
  run: (command: HostCommand) => Promise<Pick<CheckEnd, "end">>,
): Promise<{ readonly name: string; readonly why: CheckObstacle } | null> {
  for (const command of setup) {
    const { end } = await run(command);
    if (end !== "passed") {
      return { name: command.name, why: end === "failed" ? "setup-failed" : end };
    }
  }
  return null;
}

/**
 * Hands `use` a new clean copy of a commit to run commands in, and removes it.
 *
 * Invariants:
 * - Every command gets the agents' environment allowlist and no credential,
 *   and is gone before its answer is there.
 * - A report is read only from the file the host chose for this one run,
 *   after the command has ended.
 * - All calls of `compare` in one copy share `compareMs`, whatever the limit
 *   of the command is.
 *
 * @returns `refused` for a commit with a link that leads out of the copy
 */
export function withCheckCopy<T>(
  deps: CheckCopyDeps,
  request: CheckedCommit,
  limits: { readonly maxOutputChars: number; readonly compareMs: number },
  refused: T,
  use: (copy: CheckCopy) => Promise<T>,
): Promise<T> {
  const { jobId, signal, onActivity } = request;
  const { maxOutputChars } = limits;
  const now = (): number => deps.clock.now().getTime();
  return withCleanTree<T>(deps, request, async (tree) => {
    const env = await commandEnv(deps, tree);
    const run = async (command: CheckCommand, event: CheckEvent): Promise<CheckEnd> => {
      let output = "";
      let code: number | null = null;
      const report = path.join(tree.scratchDir, `report-${randomUUID()}`);
      const args = command.run.map((arg) =>
        command.report === undefined ? arg : arg.replaceAll("{report}", () => report),
      );
      const end = await runHostCommand(
        deps,
        { ...command, run: args },
        {
          ...{ cwd: tree.repoDir, ownDirs: [tree.scratchDir], env, jobId, signal },
          ...{ event, onLeft: tree.leave },
          onExit: (exit) => {
            code = exit;
          },
          onLine: (line) => {
            onActivity?.();
            output = `${output}${stripVTControlCharacters(line)}\n`;
            // Cut only now and then: a cut per line would copy the whole tail each time.
            if (output.length > 2 * maxOutputChars) output = lastLines(output, maxOutputChars);
          },
        },
      );
      const answered = end === "passed" || end === "failed";
      const written =
        answered && command.report !== undefined ? await readReport(command.report, report) : null;
      const copy = path.basename(path.dirname(tree.repoDir));
      return {
        ...{ end, output: lastLines(output, maxOutputChars) },
        ...{ code, report: written === null ? null : withoutCopy(written, copy) },
      };
    };
    let left = limits.compareMs;
    const compare = async (command: CheckCommand, event: CheckEvent): Promise<CheckEnd> => {
      if (left <= 0) return { end: "out-of-time", output: "", code: null, report: null };
      const from = now();
      const ran = await run({ ...command, timeoutMs: Math.min(command.timeoutMs, left) }, event);
      left -= now() - from;
      return ran.end === "stopped" && left <= 0 ? { ...ran, end: "out-of-time" } : ran;
    };
    return use({ run, compare });
  }).catch((error: unknown): T => {
    if (!(error instanceof LinkLeadsOutError)) throw error;
    deps.log.event("fix.check.refused", { reason: "link-leads-out", link: error.link });
    return refused;
  });
}
