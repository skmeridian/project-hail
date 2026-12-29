import path from "node:path";

import type { HailConfig } from "../../config/types.js";
import type { CleanTreeDeps } from "../../workspace/cleanTree.js";
import { rebuildLockfile } from "../../workspace/rebuildLockfile.js";
import type { LockfileRegeneration } from "../../workspace/types.js";
import { findAuditProgram } from "./auditProgram.js";
import type { ProgramFs, ProgramSearch } from "./auditProgram.js";
import { commandEnv, runHostCommand } from "./hostCommands.js";
import type { HostCommandDeps } from "./hostCommands.js";

/** For a rule without a limit of its own; the default of `sync.lockfiles[].timeout`. */
const DEFAULT_TIMEOUT_MS = 600_000;

/**
 * The program of every command in `sync.lockfiles`, with its full path, or null
 * when it is not there. The start of a worker and `hail config check --here`
 * both ask this, so they agree. Looked up once, and never in a checkout.
 */
export function lockfilePrograms(
  { repos }: Pick<HailConfig, "repos">,
  search: ProgramSearch,
  fs?: ProgramFs,
): ReadonlyMap<string, string | null> {
  const names = Object.values(repos).flatMap(({ sync }) =>
    sync.lockfiles.flatMap(({ regenerate }) => regenerate.slice(0, 1)),
  );
  return new Map(names.map((name) => [name, findAuditProgram(name, search, fs)]));
}

/** What {@link createLockfileRebuild} needs. */
export interface LockfileRebuildDeps extends HostCommandDeps, CleanTreeDeps {
  readonly tracker: HostCommandDeps["tracker"];
}

/** One lockfile to rebuild, with the operator's command for it. */
export type RebuildJob = Parameters<typeof rebuildLockfile>[1] & {
  /** Its command starts with the program as a full path. */
  readonly rule: LockfileRegeneration;
  /** Called when the command shows progress. */
  readonly onActivity?: () => void;
};

/** Rebuilds a lockfile and resolves with the id of the new blob; null when there is none to take. */
export type RebuildLockfile = (job: RebuildJob) => Promise<string | null>;

/**
 * Builds the function that rebuilds a lockfile with the operator's command.
 *
 * Invariants:
 * - The command and its arguments come from the configuration only. Nothing
 *   of the pull request becomes part of them, and no shell is involved. A
 *   program that is not a full path is not started: looked up later, it could
 *   be a file of the pull request.
 * - It runs in a clean copy (see `rebuildLockfile`) with the agents'
 *   environment allowlist: no code-host credential, no agent key, and a home
 *   directory of its own, so no registry login of the worker either.
 * - It has a time limit, is in the ledger before it starts, and its whole
 *   process tree is gone before this resolves; a stopped job ends it too.
 * - What it printed is not logged: the pull request's files shape it.
 *
 * The package manager reads the pull request's manifests as the worker, or as
 * `workspace.run_as` when that is set. Whether it runs scripts of packages is
 * up to the command.
 */
export function createLockfileRebuild(deps: LockfileRebuildDeps): RebuildLockfile {
  return async ({ rule, onActivity, ...request }) => {
    const { command = [], timeoutMs = DEFAULT_TIMEOUT_MS } = rule;
    const [program] = command;
    const thread = request.workspace.threadKey;
    if (program === undefined || !path.isAbsolute(program)) {
      deps.log.event("lockfile.rebuild", { thread, result: "no-program" });
      return null;
    }
    const outcome = await rebuildLockfile(deps, request, async (copy, cwd) => {
      const env: Record<string, string> = {
        ...(await commandEnv(deps, copy)),
        // Windows would look for the tool's helpers in the working directory first.
        NoDefaultCurrentDirectoryInExePath: "1",
      };
      // With it package managers refuse to change a lockfile.
      delete env["CI"];
      const end = await runHostCommand(
        deps,
        { name: "lockfile", run: command, timeoutMs },
        {
          ...{
            cwd,
            ownDirs: [copy.repoDir, copy.scratchDir],
            env,
            jobId: request.jobId,
            signal: request.signal,
          },
          ...{ event: "lockfile.command", onLeft: copy.leave },
          onLine: () => onActivity?.(),
        },
      );
      return end === "passed";
    });
    const rebuilt = outcome.kind === "rebuilt";
    deps.log.event("lockfile.rebuild", {
      ...{ thread, result: rebuilt ? "rebuilt" : outcome.why },
      // Thrown away with the copy.
      ...(rebuilt ? { other_files: outcome.otherFiles } : {}),
    });
    return rebuilt ? outcome.blob : null;
  };
}
