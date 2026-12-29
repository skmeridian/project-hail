import type { ExecutorDeps, HostRunRequest } from "./executorTypes.js";
import { planGitSafety } from "./gitSafety.js";
import type { GitSafetyFiles } from "./gitSafety.js";

const MINUTE_MS = 60_000;

/** The git safety files of one run, ready for use, or why the run must not start. */
export type PreparedGitSafety =
  | {
      readonly ok: true;
      readonly files: GitSafetyFiles;
      /** Removes the run's host-only directory and releases its ledger row. Never throws. */
      dispose(): Promise<void>;
    }
  | { readonly ok: false; readonly problem: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Checks the preconditions of the git safety block and creates the run's
 * host-only directory: an empty hooks directory and an empty git
 * configuration file.
 *
 * Invariants:
 * - Nothing is created unless `planGitSafety` accepted the request, and a
 *   refusal is a returned problem, never a run without the block.
 * - Register before create, release after remove: the directory has a
 *   ledger row before it exists, and the row is released only once the
 *   directory is gone, so the janitor can always find a leftover.
 * - The directory is made anew for every run (whatever was at that path is
 *   removed first) and write permission is taken off the hooks directory and
 *   the configuration file. It is outside everything the agent can write;
 *   the recreate and the read-only bit are a second line, not the first.
 */
export async function prepareGitSafety(
  deps: ExecutorDeps,
  request: HostRunRequest,
  platform: NodeJS.Platform,
): Promise<PreparedGitSafety> {
  const plan = planGitSafety({
    gitVersion: deps.gitVersion,
    identity: deps.agentGitIdentity,
    hostScratchRoot: deps.hostScratchRoot,
    runId: request.runId,
    agentWritable: [request.scratchDir, request.cwd, ...(request.agentWritableDirs ?? [])],
    platform,
  });
  if (!plan.ok) return plan;
  const { hostRunDir, files } = plan;
  const root = deps.hostScratchRoot ?? hostRunDir;

  let rowId: string;
  try {
    const slack = deps.limits?.ledgerSlackMs ?? 60 * MINUTE_MS;
    const row = await deps.ledger.register({
      kind: "tempdir",
      locator: hostRunDir,
      host: deps.hostName,
      owner: { kind: "run", id: request.runId },
      expiresAt: new Date(deps.clock.now().getTime() + request.timeoutMs + slack),
    });
    rowId = row.id;
  } catch (error) {
    return {
      ok: false,
      problem: `the git safety directory could not be registered: ${describe(error)}`,
    };
  }

  const dispose = async (): Promise<void> => {
    try {
      deps.fs.remove(hostRunDir);
    } catch (error) {
      // The row stays, so the janitor keeps the directory in sight.
      deps.log.event("agent.git-safety.remove-failed", {
        run: request.runId,
        error: describe(error),
      });
      return;
    }
    try {
      await deps.ledger.release(rowId);
    } catch (error) {
      deps.log.event("agent.git-safety.release-failed", {
        run: request.runId,
        error: describe(error),
      });
    }
  };

  try {
    deps.fs.remove(hostRunDir);
    if (deps.runAs !== undefined && deps.hostScratchRoot !== undefined) {
      deps.fs.mkdir(deps.hostScratchRoot);
      deps.fs.seal?.(deps.hostScratchRoot);
    }
    deps.fs.mkdir(files.hooksDir);
    deps.fs.writeFile(files.globalConfig, "", root);
    deps.fs.makeReadOnly(files.globalConfig);
    deps.fs.makeReadOnly(files.hooksDir);
  } catch (error) {
    await dispose();
    return {
      ok: false,
      problem: `the git safety directory could not be prepared: ${describe(error)}`,
    };
  }
  return { ok: true, files, dispose };
}
