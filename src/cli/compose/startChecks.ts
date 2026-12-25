import path from "node:path";

import { uncheckedFixRepos } from "../../config/checks/fixChecks.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import { schemaStatus } from "../../core/migrate.js";
import type { SchemaStatus } from "../../core/migrate.js";
import { JOB_NEEDS } from "../../core/types.js";
import type { JobNeed } from "../../core/types.js";
import { checkRootIsolation } from "../../workspace/preflight.js";
import type { RootProbe, RunnerEnforcement } from "../../workspace/preflight.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { MIN_HOST_GIT, namesGitVersion, oldGitProblem } from "../../workspace/gitVersion.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";

/** What the root isolation check needs from the way the worker was started. */
export interface IsolationOptions {
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly warn: (text: string) => void;
  /** Replaces the file-system probe. Tests only need this seam; the default is the real one. */
  readonly rootProbe?: RootProbe;
}

/** The repositories this instance serves (listed, routed here, not off), by slug. */
export function servedRepos(config: HailConfig): string[] {
  return Object.keys(config.repos).filter((slug) => routeRepo(config, slug) !== "drop");
}

const ENFORCEMENT_ORDER: readonly RunnerEnforcement[] = ["prompt-only", "tool-policy", "sandboxed"];

/**
 * The weakest enforcement a role that writes a workspace (`fix`, `resolve`)
 * accepts in any served repository. A role that states none accepts anything,
 * which is the weakest answer. Null when no served repository has such a role.
 */
export function weakestWriteEnforcement(config: HailConfig): RunnerEnforcement | null {
  let weakest: RunnerEnforcement | null = null;
  for (const slug of servedRepos(config)) {
    const roles = config.repos[slug]?.roles;
    for (const role of [roles?.fix, roles?.resolve]) {
      if (role === undefined) continue;
      const level = role.min_enforcement ?? "prompt-only";
      if (
        weakest === null ||
        ENFORCEMENT_ORDER.indexOf(level) < ENFORCEMENT_ORDER.indexOf(weakest)
      ) {
        weakest = level;
      }
    }
  }
  return weakest;
}

/**
 * The start-up check behind "agents cannot write the host root".
 *
 * Invariant: a worker that can run workspace jobs does not start while a
 * served repository has a role that writes a workspace and the check found a
 * problem, unless the operator set `workspace.accept_detection_only`. A
 * worker without the `workspace` capability never hands out a workspace, so
 * the check does not apply to it.
 *
 * @throws {ComposeError} naming the problem codes and the settings involved.
 */
export async function assertRootIsolation(
  config: HailConfig,
  options: IsolationOptions,
): Promise<void> {
  if (!options.capabilities.has("workspace")) return;
  const enforcement = weakestWriteEnforcement(config);
  if (enforcement === null) return;
  const { root, host_root: hostRoot, accept_detection_only: accepted } = config.workspace;
  const codes: string[] =
    hostRoot === undefined || root === undefined
      ? ["roots-not-configured"]
      : (
          await checkRootIsolation(
            {
              workRoot: path.resolve(root),
              hostRoot: path.resolve(hostRoot),
              runnerEnforcement: enforcement,
              agentIdentity: { kind: "same-user" },
            },
            options.rootProbe,
          )
        ).map((problem) => problem.code);
  if (codes.length === 0) return;
  if (accepted && !codes.includes("roots-overlap") && !codes.includes("roots-not-configured")) {
    options.warn(
      `WARNING: agents are not kept out of the host root (${codes.join(", ")}); ` +
        "workspace.accept_detection_only is set, so a change there is detected, not prevented.\n",
    );
    return;
  }
  throw new ComposeError(
    `workspace isolation check failed (${codes.join(", ")}): roles that write a workspace are ` +
      "refused. Set workspace.root and workspace.host_root to separate directories that agents " +
      "cannot write, require `sandboxed` runners for the fix and resolve roles, run this worker " +
      "without the workspace capability, or accept detection only with workspace.accept_detection_only",
  );
}

/** What the check of the installed git needs from the way the worker was started. */
export interface GitCheckOptions extends Pick<IsolationOptions, "capabilities" | "warn"> {
  /** Replaces the call of `git --version`. Tests only need this seam; the default is the real one. */
  readonly gitVersion?: () => Promise<string>;
}

/**
 * The start-up check of the installed git.
 *
 * Invariant: a worker that makes checkouts does not start with a git that is
 * known to be too old. Every fix would run, cost tokens and then fail at the
 * check before its push. A version that cannot be told is only a warning. A
 * worker without the `workspace` capability runs no git and is not asked.
 *
 * @throws {ComposeError} naming the installed version and the one to install.
 */
export async function assertGitVersion(
  env: Readonly<Record<string, string | undefined>>,
  options: GitCheckOptions,
): Promise<void> {
  if (!options.capabilities.has("workspace")) return;
  const read =
    options.gitVersion ??
    (() => new GitRunner({ exec: new NodeExec(), hostEnv: env }).text(["--version"], { cwd: "." }));
  let output: string;
  try {
    output = await read();
  } catch {
    throw new ComposeError(
      `a worker that takes agent jobs needs git ${MIN_HOST_GIT} or later, and \`git --version\` failed`,
    );
  }
  const problem = oldGitProblem(output);
  if (problem !== null) throw new ComposeError(problem);
  if (namesGitVersion(output)) return;
  options.warn(
    `WARNING: \`git --version\` names no version. This worker needs git ${MIN_HOST_GIT} or ` +
      "later: with an older one, merging the base branch and every push of a fix fail.\n",
  );
}

/**
 * Says at start which served repositories get fixes that Hail checks with
 * nothing ({@link uncheckedFixRepos}, which `hail config check` asks too). The
 * setting reads as a check, so the worker does not start quietly without one.
 * Says nothing on a worker that runs no fixes.
 */
export function warnUncheckedFixes(
  config: HailConfig,
  options: Pick<IsolationOptions, "capabilities" | "warn">,
): void {
  if (!JOB_NEEDS["run.fixer"].every((need) => options.capabilities.has(need))) return;
  const unchecked = uncheckedFixRepos(config);
  if (unchecked.length === 0) return;
  options.warn(
    `WARNING: fixes are pushed UNCHECKED for ${unchecked.join(", ")}: fix.verify_checks is on, ` +
      "but checks.commands is empty, so nothing is run before a push. Configure " +
      "checks.commands, or set fix.verify_checks to false to accept this.\n",
  );
}

/**
 * Refuses to go on unless the database's schema is exactly the one this
 * build ships: every migration applied, none unknown, none edited.
 *
 * Invariant: a process that reads and writes job and lease rows never runs
 * against a schema it was not written for, and never migrates by itself. On
 * any other answer, including a failure to ask, the pool is closed and the
 * process does not start. The message names files and the command to run.
 */
export async function assertSchemaCurrent(
  db: Db,
  runtime: Pick<HostRuntime, "readMigrations">,
): Promise<void> {
  let status: SchemaStatus;
  try {
    status = await schemaStatus(db, await runtime.readMigrations());
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
  if (status.state === "current") return;
  await db.close().catch(() => undefined);
  const detail =
    status.state === "behind"
      ? `${String(status.pending.length)} migration(s) are not applied; run \`hail migrate\` first`
      : status.state === "ahead"
        ? `the database has migrations this build does not know (${status.unknown.join(", ")}); it was migrated by a newer build, so run that build (\`hail migrate\` of this build refuses too)`
        : `applied migrations differ from the shipped files (${status.changed.join(", ")}); restore them, then run \`hail migrate\``;
  throw new ComposeError(`the database schema is not current: ${detail}`);
}
