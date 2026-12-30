import { constants } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";

import { uncheckedFixRepos } from "../../config/checks/fixChecks.js";
import { sameToolWarnings } from "../../config/checks/sameTool.js";
import { weakestWriteEnforcement } from "../../config/checks/workerStart.js";
import type { ConfigOrigin } from "../../config/load.js";
import { routeRepo } from "../../config/resolve.js";
import { parseSecretRef } from "../../config/schema/primitives.js";
import type { HailConfig } from "../../config/types.js";
import { secretFilePath } from "../../secrets/providers/file.js";
import { secretDeclarations } from "../../config/checks/secrets.js";
import { callRunAs } from "../../runners/process/runAsCall.js";
import {
  controlGroupOf,
  accountFromPasswd,
  databaseTarget,
  homeFromPasswd,
  parseProbeReport,
  noNewPrivilegesSentence,
  windowsAccessSentence,
  runAsRefusal,
  windowsInterop,
  windowsMountPoints,
  ownNodePath,
  shippedLauncherPath,
  sudoersRule,
} from "../../runners/process/runAs.js";
import type { RunAsProbe, WindowsAccessReport } from "../../runners/process/runAs.js";
import type { Db } from "../../core/db.js";
import { schemaStatus } from "../../core/migrate.js";
import type { SchemaStatus } from "../../core/migrate.js";
import { JOB_NEEDS } from "../../core/types.js";
import type { JobNeed } from "../../core/types.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { MIN_HOST_GIT, namesGitVersion, oldGitProblem } from "../../workspace/gitVersion.js";
import { checkRootIsolation, nodeRootProbe } from "../../workspace/preflight.js";
import type { AgentIdentity, RootProbe } from "../../workspace/preflight.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";

/** What the root isolation check needs from the way the worker was started. */
export interface IsolationOptions {
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly warn: (text: string) => void;
  /** Replaces the file-system probe. Tests only need this seam; the default is the real one. */
  readonly rootProbe?: RootProbe;
  /** Replaces `/etc/passwd` and `/etc/group`. Tests only. */
  readonly accountOf?: (
    user: string,
  ) => Promise<{ readonly uid: number; readonly gids: readonly number[] } | null>;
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
        agentIdentity: await agentIdentityOf(config, options.accountOf),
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

const ENV_DATABASE_URL = "HAIL_DATABASE_URL";
const DEFAULT_ENV_FILE = "/etc/hail/hail.env";

async function readAccount(user: string): Promise<{ uid: number; gids: readonly number[] } | null> {
  const [passwd, groups] = await Promise.all([
    readFile("/etc/passwd", "utf8").catch(() => ""),
    readFile("/etc/group", "utf8").catch(() => ""),
  ]);
  const account = accountFromPasswd(passwd, groups, user);
  return account === null ? null : { uid: account.uid, gids: account.gids };
}

async function agentIdentityOf(
  config: HailConfig,
  accountOf: IsolationOptions["accountOf"],
): Promise<AgentIdentity> {
  const user = config.workspace.run_as?.user;
  if (user === undefined) return { kind: "same-user" };
  const account = await (accountOf ?? readAccount)(user);
  return account === null
    ? { kind: "other-user" }
    : { kind: "other-user", uid: account.uid, gids: account.gids };
}

function fileSecret(value: string): string | null {
  const parsed = parseSecretRef(value);
  return parsed?.source === "file" ? secretFilePath(parsed.path) : null;
}

function appKeyFiles(config: HailConfig): string[] {
  const files: string[] = [];
  for (const forge of Object.values(config.forges)) {
    if (forge.auth.type !== "app") continue;
    const file = fileSecret(forge.auth.private_key);
    if (file !== null) files.push(file);
  }
  return files;
}

/**
 * Places in another person's home that hold a sign-in or a key. A folder that
 * is private by itself is named as a folder; for a program that leaves its
 * folder readable, the file with the key is named.
 */
const PRIVATE_PLACES: readonly string[] = [
  ...[".claude", ".codex", ".gemini", ".grok", ".config/opencode", ".ssh"],
  ...[".pgpass", ".netrc", ".git-credentials", ".npmrc"],
  ...[".config/gh/hosts.yml", ".aws/credentials", ".azure/msal_token_cache.json"],
  ...[".config/gcloud/credentials.db", ".kube/config", ".docker/config.json"],
];

function configuredSecretFiles(config: HailConfig): string[] {
  const agentSecretNames = new Set<string>();
  const collectAgentRefs = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(/\$\{secret:([A-Za-z][A-Za-z0-9_.-]{0,63})\}/gu)) {
        const name = match[1];
        if (name !== undefined) agentSecretNames.add(name);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) collectAgentRefs(item);
    } else if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) collectAgentRefs(item);
    }
  };
  collectAgentRefs(config.agents);
  const files: string[] = [];
  for (const declaration of secretDeclarations(config.secrets)) {
    if (declaration.scheme === "file" && !agentSecretNames.has(declaration.name)) {
      const file = secretFilePath(declaration.locator);
      if (file !== null) files.push(file);
    }
  }
  return files;
}

/** What {@link assertRunAs} needs. The probe is injected in tests so nothing calls sudo. */
export interface RunAsCheckOptions {
  readonly capabilities: IsolationOptions["capabilities"];
  readonly warn: (text: string) => void;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configOrigin?: ConfigOrigin;
  readonly probe?: (
    user: string,
    frame: RunAsProbe,
  ) => Promise<{ readonly code: number | null; readonly stdout: string }>;
  readonly launcherExists?: () => Promise<boolean>;
  readonly fileExists?: (file: string) => Promise<boolean>;
  /** Follows every link in a path. Replaced in tests. */
  readonly realPath?: (file: string) => Promise<string>;
  /** The worker's process id: the agent user must not read its environment. */
  readonly pid: number;
  readonly hailUser?: string;
  /** Reads the kernel's release text, which names WSL. Replaced in tests. */
  readonly kernelRelease?: () => Promise<string>;
  /** Service account name, injected with passwd text for cross-platform tests. */
  readonly userName?: string;
  readonly nodePath?: string;
  readonly launcherPath?: string;
  /** Replaces `/etc/passwd` for deterministic start-check tests. */
  readonly passwdText?: string;
  readonly windowsAccess?: WindowsAccessReport;
}

const NO_WINDOWS: WindowsAccessReport = {
  wsl: false,
  driveReadable: false,
  interopEnabled: false,
};

async function localWindowsAccess(
  kernelRelease: () => Promise<string> = () => readFile("/proc/sys/kernel/osrelease", "utf8"),
): Promise<WindowsAccessReport> {
  let release: string;
  try {
    release = await kernelRelease();
  } catch {
    throw new ComposeError(
      "could not determine the kernel release, so this worker cannot assume that this host is not WSL",
    );
  }
  const wsl = release.toLowerCase().includes("microsoft");
  if (!wsl) return NO_WINDOWS;
  const mounts = await readFile("/proc/mounts", "utf8").catch(() => null);
  let driveReadable: boolean | null = mounts === null ? null : false;
  if (mounts !== null) {
    for (const mountPoint of windowsMountPoints(mounts)) {
      try {
        await access(mountPoint, constants.R_OK | constants.X_OK);
        driveReadable = true;
      } catch (error) {
        if (!(
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          ["EACCES", "ENOENT"].includes(String(error.code))
        ))
          driveReadable = null;
      }
    }
  }
  const interopEnabled = await windowsInterop(async (file) => {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  });
  return { wsl, driveReadable, interopEnabled };
}

function runsCode(capabilities: IsolationOptions["capabilities"]): boolean {
  return capabilities.has("agent") || capabilities.has("workspace");
}

/**
 * With `workspace.run_as`, prove as that user that the App key, the
 * configuration, the environment file and the backups cannot be read, that the database
 * cannot be entered as hail, and that the work root can be walked through
 * and not written. Without
 * the setting, a live worker is warned. A failure in live mode refuses to
 * start and says what to change.
 *
 * @throws {ComposeError} naming the setting and the change, never a secret.
 */
export async function assertRunAs(config: HailConfig, options: RunAsCheckOptions): Promise<void> {
  if (!runsCode(options.capabilities)) return;
  const runAs = config.workspace.run_as;
  const live = liveWrites(config).length > 0;
  if (runAs === undefined) {
    // WSL is a Linux; a worker on Windows or macOS itself has nothing to look up here.
    const accessReport =
      options.windowsAccess ??
      (options.platform === "linux" ? await localWindowsAccess(options.kernelRelease) : NO_WINDOWS);
    const windowsSentence = windowsAccessSentence(
      accessReport,
      config.workspace.accept_windows_access,
    );
    if (windowsSentence?.kind === "refuse") throw new ComposeError(windowsSentence.sentence);
    if (windowsSentence?.kind === "warn") options.warn(`WARNING: ${windowsSentence.sentence}\n`);
  }
  if (runAs === undefined) {
    if (!live) return;
    options.warn(
      "WARNING: agents and the commands that run a pull request's code run as this worker's " +
        "account, which can read keys and configuration. Set workspace.run_as. See docs/runners.md.\n",
    );
    return;
  }
  if (options.platform !== "linux") {
    throw new ComposeError(
      "workspace.run_as is set, and Windows and macOS cannot start a process as another user " +
        "this way. Take workspace.run_as out, or run the worker on Linux.",
    );
  }
  const nodePath = options.nodePath ?? ownNodePath();
  const launcherPath = options.launcherPath ?? shippedLauncherPath();
  const hailUser = options.hailUser ?? options.userName ?? userInfo().username;
  const rule = sudoersRule(hailUser, runAs.user, nodePath, launcherPath);
  const ruleText =
    rule ??
    `no sudoers rule can be written for ${hailUser} and ${runAs.user}: both must be account names, ` +
      "and the node and launcher paths must be absolute and contain no spaces";
  const fail = (sentence: string, withRule = false): void => {
    const text = withRule
      ? `${sentence} The sudoers rule for this machine is: ${ruleText}`
      : sentence;
    throw new ComposeError(text);
  };
  const exists =
    options.launcherExists ??
    (async () =>
      access(launcherPath).then(
        () => true,
        () => false,
      ));
  if (!(await exists())) {
    fail(
      "the run_as launcher is not there. Build Hail so dist/runners/process/runAsLauncher.js exists.",
      true,
    );
    return;
  }
  if (rule === null) {
    fail("workspace.run_as cannot be expressed as one sudoers rule.", true);
    return;
  }
  const present =
    options.fileExists ??
    ((file: string) =>
      access(file).then(
        () => true,
        () => false,
      ));
  const paths = [...new Set([...appKeyFiles(config), ...configuredSecretFiles(config)])];
  if (options.configOrigin?.kind === "file" && path.isAbsolute(options.configOrigin.path)) {
    paths.push(options.configOrigin.path);
  }
  const envFile = options.env["HAIL_ENV_FILE"] ?? DEFAULT_ENV_FILE;
  if (path.isAbsolute(envFile) && (await present(envFile))) paths.push(envFile);
  // The key that signs in for the second backup copy, and the dumps, which are plain text.
  for (const name of ["HAIL_BACKUP_COPY_SIGNIN", "HAIL_BACKUP_DIR"]) {
    const kept = options.env[name];
    if (kept !== undefined && path.isAbsolute(kept)) paths.push(kept);
  }
  const passwd = options.passwdText ?? (await readFile("/etc/passwd", "utf8").catch(() => null));
  if (passwd === null || passwd.length === 0) {
    fail(
      "the worker could not read /etc/passwd, so it cannot check private home files. Restore read access and restart Hail",
    );
    return;
  }
  const hailHome = homeFromPasswd(passwd, hailUser);
  if (hailHome !== null) paths.push(hailHome);
  paths.push(`/proc/${String(options.pid)}/environ`);
  for (const line of passwd.split(/\r?\n/u)) {
    const user = line.split(":", 1)[0];
    if (user === undefined || user === hailUser || user === runAs.user) continue;
    const agentHome = homeFromPasswd(passwd, user);
    if (agentHome === null) continue;
    for (const name of PRIVATE_PLACES) {
      paths.push(path.join(agentHome, name));
    }
  }
  const database = databaseTarget(options.env[ENV_DATABASE_URL] ?? "");
  if (options.env[ENV_DATABASE_URL] !== undefined && database === null) {
    fail(
      `workspace.run_as is set and ${ENV_DATABASE_URL} is not a postgres URL this check can use.`,
    );
    return;
  }
  // The worker works in the real folder, so that is the one to look at when a root is a link.
  const real = options.realPath ?? ((file: string) => realpath(file));
  const roots: { readonly named: string; readonly real: string }[] = [];
  for (const root of [config.workspace.root, config.workspace.host_root]) {
    if (root === undefined) continue;
    const named = path.resolve(root);
    const found = await real(named).catch(() => null);
    if (found === null) {
      fail(
        `the folder ${named} could not be looked up. Create it, and let the worker's user read it`,
      );
      return;
    }
    roots.push({ named, real: found });
  }
  const writeDir = config.workspace.root === undefined ? undefined : roots[0]?.real;
  const installPaths = new Set<string>();
  // Whoever can write a folder above a root, or above a link to it, can put another in its place.
  const above = roots.flatMap(({ named, real: found }) => [
    path.dirname(named),
    path.dirname(found),
  ]);
  for (const from of [nodePath, launcherPath, ...above]) {
    let parent = path.resolve(from);
    while (parent !== path.dirname(parent)) {
      installPaths.add(parent);
      parent = path.dirname(parent);
    }
  }
  const frame: RunAsProbe = {
    op: "probe",
    paths,
    workerCgroup: await readFile("/proc/self/cgroup", "utf8").then(controlGroupOf, () => null),
    installPaths: [...installPaths],
    ...(writeDir === undefined ? {} : { writeDir }),
    ...(database === null ? {} : { db: database }),
  };
  const probe =
    options.probe ??
    (async (user: string, asked: RunAsProbe) => {
      const result = await callRunAs({ user, frame: asked, nodePath, launcherPath });
      return { code: result.code, stdout: result.stdout };
    });
  let report;
  try {
    const result = await probe(runAs.user, frame);
    report = result.code === 0 ? parseProbeReport(result.stdout) : null;
  } catch {
    report = null;
  }
  if (report === null) {
    const status = await readFile("/proc/self/status", "utf8").catch(() => "");
    const serviceProblem = noNewPrivilegesSentence(status);
    fail(
      serviceProblem ??
        "workspace.run_as could not be proved. sudo -n must run only the launcher, as that user.",
      true,
    );
    return;
  }
  const windowsSentence = windowsAccessSentence(
    {
      wsl: report.wsl ?? false,
      driveReadable: report.windowsDriveReadable ?? null,
      interopEnabled: report.windowsInteropEnabled ?? null,
    },
    config.workspace.accept_windows_access,
  );
  if (windowsSentence?.kind === "refuse") fail(windowsSentence.sentence);
  if (windowsSentence?.kind === "warn") options.warn(`WARNING: ${windowsSentence.sentence}\n`);
  const refusal = runAsRefusal(report);
  if (refusal !== null) fail(refusal);
  if (report.sudoRule === "unknown") {
    options.warn(
      "WARNING: Hail could not tell whether the agent user has a sudo rule. Check `sudo -n -l` as that user; it must not be able to use sudo.\n",
    );
  }
  if ((report.unownedProcesses ?? 0) > 0) {
    options.warn(
      `WARNING: workspace.run_as found ${String(report.unownedProcesses)} process(es) of the agent account outside a known run; inspect them manually, Hail will not kill them.\n`,
    );
  }
  if (report.unsafeProcessScope === true) {
    options.warn(
      "WARNING: the agents can start programs outside the control group of the worker. While a person is logged in as the agent account, cleanup may count as not proven. Hide /run/user from the worker, as the run_as drop-in does.\n",
    );
  }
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
