import path from "node:path";

import { formatPath } from "../../config/errors.js";
import type { ConfigIssue } from "../../config/errors.js";
import type { ConfigEnv, ConfigFiles } from "../../config/load.js";
import { agentReviewersOf } from "../../config/reviewStages.js";
import { seatAgentIds } from "../../config/seats.js";
import type { HailConfig } from "../../config/types.js";
import { resolveCommand } from "../../runners/process/command.js";
import type { CommandFs } from "../../runners/process/command.js";
import { createNodeProcessHost, nodeCommandFs } from "../../runners/process/nodeProcessHost.js";
import { isInsideDir } from "../../runners/process/strays.js";
import { absolutePathEntries } from "../../util/programPath.js";
import type { RootProbe } from "../../workspace/preflight.js";
import { agentReadingFindings } from "./agentReading.js";
import { nodeProgramFs } from "./auditProgram.js";
import { lockfilePrograms } from "./lockfileRebuild.js";
import { formatFindings } from "./onlineCheck.js";
import { ComposeError } from "./runtime.js";
import { RunnerConfigError, composeRunners } from "./runners.js";
import { assertRootIsolation, servedRepos } from "./startChecks.js";

/** What a look at this machine found. */
export interface MachineFindings {
  /** Why a worker that runs agents could not work here. They fail the check. */
  readonly problems: readonly ConfigIssue[];
  readonly warnings: readonly ConfigIssue[];
}

/** What {@link machineFindings} needs of the process it runs in. */
export interface MachineRuntime {
  readonly env: ConfigEnv;
  readonly files: ConfigFiles;
  readonly platform: NodeJS.Platform;
  /** Relative adapter paths resolve against this directory. */
  readonly configDir: string;
  /** Tests only need these; the defaults are the real file system. */
  readonly signIns?: () => Promise<readonly string[]>;
  readonly commandFs?: CommandFs;
  readonly rootProbe?: RootProbe;
  /** The path with every link followed, or null when it does not exist. */
  readonly realPath?: (file: string) => string | null;
}

/** The settings whose directory holds an entry of `PATH`, links followed. */
function rootsOnPath(config: HailConfig, runtime: MachineRuntime): string[] {
  const { env, platform } = runtime;
  const realPath = runtime.realPath ?? ((file: string) => nodeProgramFs.realPath(file));
  const windows = platform === "win32";
  const both = (dir: string): string[] => [dir, realPath(dir) ?? dir];
  const entries = Object.entries(env)
    .filter(([name]) => (windows ? name.toLowerCase() === "path" : name === "PATH"))
    .flatMap(([, value]) => absolutePathEntries(value ?? "", platform).split(windows ? ";" : ":"))
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter((entry) => entry !== "")
    .flatMap(both);
  return (["root", "host_root"] as const).flatMap((key) => {
    const root = config.workspace[key];
    if (root === undefined) return [];
    const inside = both((windows ? path.win32 : path.posix).resolve(root)).some((dir) =>
      entries.some((entry) => isInsideDir(dir, entry, platform)),
    );
    return inside ? [`workspace.${key}`] : [];
  });
}

/** A warning for each program of `sync.lockfiles` in a served repository that is not here. */
function missingLockfilePrograms(config: HailConfig, runtime: MachineRuntime): ConfigIssue[] {
  const { env, platform, commandFs = nodeProgramFs } = runtime;
  const { root, host_root: hostRoot } = config.workspace;
  const untrusted = [root, hostRoot].flatMap((dir) => (dir === undefined ? [] : [dir]));
  const fs = {
    isFile: (file: string) => commandFs.isFile(file),
    realPath: runtime.realPath ?? ((file: string) => nodeProgramFs.realPath(file)),
  };
  return servedRepos(config).flatMap((slug) => {
    const repo = config.repos[slug];
    if (repo === undefined) return [];
    const programs = lockfilePrograms(
      { repos: { [slug]: repo } },
      { env, platform, untrusted },
      fs,
    );
    return [...programs].flatMap(([name, file]) =>
      file !== null
        ? []
        : [
            {
              path: formatPath(["repos", slug, "sync", "lockfiles"]),
              message:
                `the program ${JSON.stringify(name)} was not found here, so a conflict in its lockfile goes to a person. ` +
                "Install it, add its directory to PATH, or write its full path",
            },
          ],
    );
  });
}

/** The agents that a role or an external reviewer of a served repository names. */
export function agentsInUse(config: HailConfig): Set<string> {
  const used = new Set<string>();
  for (const slug of servedRepos(config)) {
    const repo = config.repos[slug];
    if (repo === undefined) continue;
    for (const seat of [repo.roles.review, repo.roles.fix, repo.roles.resolve]) {
      if (seat !== undefined) for (const id of seatAgentIds(seat)) used.add(id);
    }
    for (const id of agentReviewersOf(config, repo)) {
      const reviewer = config.reviewers[id];
      if (reviewer?.type === "agent")
        for (const agentId of seatAgentIds(reviewer)) used.add(agentId);
    }
  }
  return used;
}

/**
 * Whether a worker with `--capabilities agent` could work on this machine:
 * its two directories, for every agent in use its program and the variables it
 * signs in with, and the programs that rebuild lockfiles.
 *
 * Invariants:
 * - Nothing is started, written or sent, and no secret is resolved.
 * - Only names of variables are reported, never a value.
 * - An agent is found by the function that starts it later
 *   ({@link resolveCommand}), and the directories are judged by the function a
 *   worker calls at start ({@link assertRootIsolation}).
 */
export async function machineFindings(
  config: HailConfig,
  runtime: MachineRuntime,
): Promise<MachineFindings> {
  const { env, files, platform, configDir } = runtime;
  const problems: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];
  const isSet = (name: string): boolean => (env[name] ?? "").trim() !== "";
  try {
    await assertRootIsolation(config, {
      capabilities: new Set(["workspace"]),
      warn: (text) => {
        warnings.push({ path: "", message: text.replace(/^WARNING: /u, "").trimEnd() });
      },
      ...(runtime.rootProbe === undefined ? {} : { rootProbe: runtime.rootProbe }),
    });
  } catch (error) {
    if (!(error instanceof ComposeError)) throw error;
    problems.push({ path: "", message: error.message });
  }
  for (const setting of rootsOnPath(config, runtime)) {
    warnings.push({
      path: setting,
      message:
        "an entry of PATH lies in this directory, which holds the files of pull requests. " +
        "Take it out of PATH: programs are looked up there",
    });
  }

  warnings.push(...missingLockfilePrograms(config, runtime));

  let runners: Awaited<ReturnType<typeof composeRunners>>;
  try {
    const processHost = createNodeProcessHost({ hostEnv: env });
    runners = await composeRunners(config, { files, configDir, platform, processHost });
  } catch (error) {
    if (!(error instanceof RunnerConfigError || error instanceof TypeError)) throw error;
    return { problems: [...problems, { path: "", message: error.message }], warnings };
  }
  const reading = await agentReadingFindings({
    ...{ config, registry: runners.registry, platform },
    ...(runtime.signIns === undefined ? {} : { signIns: runtime.signIns }),
  });
  problems.push(...reading.problems);
  warnings.push(...reading.warnings);
  if (servedRepos(config).some((slug) => config.repos[slug]?.mode === "live")) {
    const message =
      "for a live repository, the start of a worker also asks the code host whether it is public, " +
      "and an agent for its version. That was not asked here";
    warnings.push({ path: "", message });
  }
  const present = Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
  );
  for (const id of agentsInUse(config)) {
    const { mode, apiKeyEnv = [] } = runners.authOf(id);
    if (mode === "api-key" && apiKeyEnv.length > 0 && !apiKeyEnv.some(isSet)) {
      problems.push({
        path: formatPath(["agents", id, "auth", "api_key_env"]),
        message: `${apiKeyEnv.join(" and ")} is not set here, so the agent has no key`,
      });
    }
    const program = runners.programOf(id);
    if (program === null) continue;
    const found = resolveCommand(
      // composeRunners has refused a relative path, so the directory decides nothing.
      { command: program.command, args: [], cwd: configDir, env: present, platform },
      runtime.commandFs ?? nodeCommandFs,
    );
    if (!found.ok) {
      problems.push({
        path: formatPath(["agents", id]),
        message: `its program ${JSON.stringify(program.command)} was not found here. Install it, add its directory to PATH, or set command to its full path`,
      });
    }
    if (program.signInEnv.length > 0 && !program.signInEnv.some(isSet)) {
      warnings.push({
        path: formatPath(["agents", id, "auth"]),
        message:
          `${program.signInEnv.join(" or ")} is not set here. An agent starts with an empty home ` +
          "directory, so without it the agent is probably not signed in",
      });
    }
  }
  return { problems, warnings };
}

/** The text `hail config check --here` adds to its report. */
export function formatMachine(found: MachineFindings): string {
  return formatFindings("looked at this machine", { ...found, notes: [] });
}
