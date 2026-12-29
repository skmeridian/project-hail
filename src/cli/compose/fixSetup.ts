import path from "node:path";

import type { PreparedCheckout } from "../../pipeline/handlers/fixPorts.js";
import { WorkspaceTamperedError } from "../../workspace/agentRepo.js";
import { assertNoLinkOut, LinkLeadsOutError } from "../../workspace/cleanTree.js";
import type { HostGit, Workspace } from "../../workspace/types.js";
import { prepare } from "./checkCopy.js";
import type { FixCheckOptions } from "./fixChecks.js";
import { commandEnv, runHostCommand } from "./hostCommands.js";

/** A checkout nobody has worked in yet. */
export interface FixSetupRequest {
  readonly workspace: Workspace;
  readonly hostGit: Pick<HostGit, "startOver">;
  readonly jobId: string;
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
  /** Called when a command could not be ended and may still write to the checkout. */
  onLeft(this: void): void;
}

/** Runs `checks.setup` in a fixer's checkout, before the agent starts. */
export type RunFixSetup = (request: FixSetupRequest) => Promise<PreparedCheckout>;

/**
 * Builds the runner of `checks.setup` for the fixer's own checkout, so that
 * the agent can run the tests without installing anything first.
 *
 * Invariants:
 * - The commands run as before a push: argument lists of the operator, the
 *   agents' environment allowlist, no credential, a time limit each.
 * - They have a home and temporary directory of their own. They run code of
 *   the pull request, which must not leave settings in the agent's.
 * - Nothing they did becomes part of a fix. Afterwards the checkout is at the
 *   commit it was made at, in its files and in the agent's repository, and
 *   only ignored files stay. Where that fails it is `unusable`.
 * - Nothing runs on a commit with a link that leads out of the checkout.
 * - A failure is told by the operator's name of the command, never by what it
 *   printed.
 */
export function createFixSetup(
  options: Omit<FixCheckOptions, "layout" | "tracker" | "clock"> & Pick<FixCheckOptions, "tracker">,
): RunFixSetup {
  return async ({ workspace, hostGit, jobId, signal, onActivity, onLeft }) => {
    const { log } = options;
    const { setup } = options.settingsFor(workspace.repo);
    const [first] = setup;
    if (first === undefined) return { kind: "ready" };
    try {
      await assertNoLinkOut(options.git, workspace, signal);
    } catch (error) {
      if (!(error instanceof LinkLeadsOutError)) throw error;
      log.event("fix.setup.refused", { reason: "link-leads-out", link: error.link });
      return { kind: "failed", command: first.name };
    }
    const dirs = {
      scratchDir: path.join(workspace.tempDir, "setup"),
      hostDir: path.join(workspace.hostDir, "setup"),
    };
    const env = await commandEnv(options, { ...dirs, checkout: workspace.path });
    let left = false;
    const obstacle = await prepare(setup, async (command) => ({
      end: await runHostCommand(options, command, {
        ...{ cwd: workspace.path, ownDirs: [dirs.scratchDir], env, jobId, signal },
        event: "fix.setup",
        onLeft: () => {
          left = true;
          onLeft();
        },
        onLine: () => onActivity?.(),
      }),
    }));
    const clean =
      !left &&
      (await hostGit.startOver(workspace, signal).catch((error: unknown) => {
        // Somebody wrote to the host's own directory: that is for a person to look at.
        if (signal.aborted || error instanceof WorkspaceTamperedError) throw error;
        return false;
      }));
    if (!clean) {
      log.event("fix.setup.unusable", { process_left: left });
      return { kind: "unusable" };
    }
    return obstacle === null ? { kind: "ready" } : { kind: "failed", command: obstacle.name };
  };
}
