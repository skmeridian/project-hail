import path from "node:path";

import { uncheckedFixRepos } from "../../config/checks/fixChecks.js";
import { sameToolWarnings } from "../../config/checks/sameTool.js";
import { weakestWriteEnforcement } from "../../config/checks/workerStart.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import { schemaStatus } from "../../core/migrate.js";
import type { SchemaStatus } from "../../core/migrate.js";
import { JOB_NEEDS } from "../../core/types.js";
import type { JobNeed } from "../../core/types.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { MIN_HOST_GIT, namesGitVersion, oldGitProblem } from "../../workspace/gitVersion.js";
import { checkRootIsolation, nodeRootProbe } from "../../workspace/preflight.js";
import type { RootProbe } from "../../workspace/preflight.js";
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

/** One live repository, and the writes Hail will make there. */
export interface LiveWrite {
  readonly repo: string;
  /** In order: posts, then fixes, branch updates and merges, each only when that step can write. */
  readonly steps: readonly string[];
}

/**
 * What a worker says for each repository it starts in live mode.
 *
 * Posts always. Fixes when a fix role is on (`fix.enabled` and `roles.fix`).
 * Branch updates when the host merges the base in (`sync.policy` is
 * `merge-base`); `require-human` and `never` push nothing, so they are not
 * named. Merges unless `merge.mode` is `manual` or `dry-run`.
 */
export function liveWrites(config: HailConfig): LiveWrite[] {
  const lines: LiveWrite[] = [];
  for (const slug of servedRepos(config)) {
    if (routeRepo(config, slug) !== "live") continue;
    const repo = config.repos[slug];
    if (repo === undefined) continue;
    const steps = ["posts"];
    if (repo.fix.enabled && repo.roles.fix !== undefined) steps.push("fixes");
    if (repo.sync.policy === "merge-base") steps.push("branch updates");
    if (repo.merge.mode !== "manual" && repo.merge.mode !== "dry-run") steps.push("merges");
    lines.push({ repo: slug, steps });
  }
  return lines;
}

/** The one terminal line for {@link liveWrites}. */
export function liveSentence(line: LiveWrite): string {
  return `${line.repo}: Hail writes there (${line.steps.join(", ")})`;
}

/**
 * The start-up check behind "agents cannot write the host root".
 *
 * Invariant: a worker that can run workspace jobs does not start without its
 * two directories, nor while a served repository has a role that writes a
 * workspace and the check found a problem, unless the operator set
 * `workspace.accept_detection_only`. A worker without the `workspace`
 * capability never hands out a workspace, so the check does not apply to it.
 *
 * @throws {ComposeError} with every problem at once, each naming its setting.
 */
export async function assertRootIsolation(
  config: HailConfig,
  options: IsolationOptions,
): Promise<void> {
  if (!options.capabilities.has("workspace")) return;
  const { root, host_root: hostRoot, accept_detection_only: accepted } = config.workspace;
  const problems = await rootProblems(config, options.rootProbe);
  if (root !== undefined && hostRoot !== undefined) {
    const found = await checkRootIsolation(
      {
        workRoot: path.resolve(root),
        hostRoot: path.resolve(hostRoot),
        // Without a role that writes, only the layout counts.
        runnerEnforcement: weakestWriteEnforcement(config) ?? "sandboxed",
        agentIdentity: { kind: "same-user" },
      },
      options.rootProbe,
    );
    for (const { code, detail } of found) {
      // Said above, with the name of the setting.
      if (code === "host-root-missing") continue;
      if (code === "roots-overlap") {
        problems.push(`workspace.root and workspace.host_root: ${detail} (${code})`);
      } else if (accepted) {
        options.warn(
          `WARNING: agents are not kept out of the host root (${code}); ` +
            "workspace.accept_detection_only is set, so a change there is detected, not prevented.\n",
        );
      } else {
        problems.push(
          `workspace.host_root: ${detail} (${code}). The safer way is an agent with a sandbox and ` +
            "min_enforcement: sandboxed on the fix and resolve roles; to accept detection only, " +
            "set workspace.accept_detection_only",
        );
      }
    }
  }
  if (problems.length === 0) return;
  throw new ComposeError(
    ["the workspace directories cannot be used:", ...problems.map((one) => `  - ${one}`)].join(
      "\n",
    ),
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
 * What is wrong with the two workspace directories themselves, one line for
 * each, naming the setting. Hail does not make them: a misspelled path would
 * otherwise become a new, empty place.
 */
export async function rootProblems(
  config: HailConfig,
  probe: Pick<RootProbe, "stat"> = nodeRootProbe,
): Promise<string[]> {
  const problems: string[] = [];
  for (const key of ["root", "host_root"] as const) {
    const directory = config.workspace[key];
    if (directory === undefined) {
      problems.push(`workspace.${key} is not set`);
    } else if ((await probe.stat(path.resolve(directory))) === null) {
      problems.push(
        `workspace.${key}: the directory does not exist, or is not a directory. Create it first`,
      );
    }
  }
  return problems;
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
 * Says at start where a rule that wants another agent can be met by the same
 * tool under another name ({@link sameToolWarnings}, which `hail config check`
 * asks too). Only names agents. Says nothing on a worker that runs no agents.
 */
export function warnSameTool(
  config: HailConfig,
  options: Pick<IsolationOptions, "capabilities" | "warn">,
): void {
  if (!options.capabilities.has("agent")) return;
  const found = sameToolWarnings(config);
  if (found.length === 0) return;
  const lines = found.map(({ path, message }) => `  ${path} ${message}\n`);
  options.warn(`WARNING: agents that must differ are the same tool.\n${lines.join("")}`);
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
