/**
 * Running an agent as another Linux user: the sudo argument array, the frame
 * on the control pipe, and the decisions the start check makes. Nothing here
 * starts a process. The launcher and the worker both use these rules, so the
 * sudoers line in the docs and the line a worker prints are the same string.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RUN_MARKER_ENV, isRunMarker } from "./marker.js";

/** A Linux account name that cannot be read as a flag or a sudoers metacharacter. */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/u;
/** An absolute path sudoers can quote by appearing bare: no spaces, no separators it treats specially. */
const SUDOERS_PATH = /^\/[A-Za-z0-9._+@/-]+$/u;

export const RUN_AS_LEADER_ENV = "HAIL_RUN_AS_LEADER";

/** The most bytes one frame may carry. A larger one is refused, not truncated. */
export const MAX_FRAME_BYTES = 4_000_000;

/** Formats the launcher's pid and Linux start ticks as one strict line. */
export function formatRunAsProcess(pid: number, start: string): string {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !/^\d+$/u.test(start)) {
    throw new Error("invalid run-as process identity");
  }
  return `${String(pid)}:${start}`;
}

/** Parses exactly one launcher process identity line. */
export function parseRunAsProcess(line: string): { readonly pid: number; readonly start: string } {
  const match = /^(\d+):(\d+)$/u.exec(line);
  const pid = match?.[1] === undefined ? NaN : Number(match[1]);
  if (match === null || !Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error("the processes of this host could not be listed");
  }
  return { pid, start: match[2] ?? "" };
}

/** The control group systemd keeps a process in, from the text of its `cgroup` file. */
export function controlGroupOf(text: string): string | null {
  return /^(?:0:|\d+:name=systemd):(\/.*)$/mu.exec(text)?.[1] ?? null;
}

export function groupWithin(group: string, parent: string): boolean {
  return group === parent || group.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

/**
 * Whether a process of the agent account that nobody can look into may belong
 * to a run. A service's process stays in the control group of the service, so
 * one elsewhere is a person's login or a container. That holds only while the
 * agents cannot reach a user manager, which would start programs for them in
 * the login's groups. A process older than the run is never one of the run.
 */
export function mayBeOfRun(process: {
  readonly group: string | null;
  readonly start: string | null;
  readonly ownGroup: string | null;
  readonly uid: number;
  /** The agents may start programs outside the group of the worker. */
  readonly openScope: boolean;
  /** The start time of the run, where the caller knows it. */
  readonly since: string | null;
}): boolean {
  const { group, start, ownGroup, since } = process;
  if (since !== null && start !== null && BigInt(start) < BigInt(since)) return false;
  if (group === null || ownGroup === null || groupWithin(group, ownGroup)) return true;
  return process.openScope && groupWithin(group, `/user.slice/user-${String(process.uid)}.slice`);
}

/** A Z leader still needs cleanup when other threads remain in the process. */
export function zombieHasLiveThreads(state: string, threads: number | null): boolean {
  return state === "Z" && threads !== null && Number.isSafeInteger(threads) && threads > 1;
}

export function isRunUser(user: string): boolean {
  return USER_NAME.test(user);
}

export function isSudoersPath(file: string): boolean {
  return SUDOERS_PATH.test(file);
}

/**
 * The exact sudoers rule. Null when a name or a path could not be written
 * without a wildcard or a shell character. There is no wildcard: sudoers
 * allows this command and nothing else.
 */
export function sudoersRule(
  hailUser: string,
  runUser: string,
  nodePath: string,
  launcherPath: string,
): string | null {
  if (!isRunUser(hailUser) || !isRunUser(runUser)) return null;
  if (!isSudoersPath(nodePath) || !isSudoersPath(launcherPath)) return null;
  return `${hailUser} ALL=(${runUser}) NOPASSWD: ${nodePath} ${launcherPath}`;
}

/** `sudo -n -u <user> -- <node> <launcher>`, and nothing after the launcher. */
export function sudoArgv(
  user: string,
  nodePath: string,
  launcherPath: string,
  sudo = "sudo",
): readonly string[] {
  return [sudo, "-n", "-u", user, "--", nodePath, launcherPath];
}

/** The launcher tsc emits beside this module. Under tsx that file is not there until a build. */
/** The node program that runs Hail, which is also the one the sudoers rule names. */
export function ownNodePath(): string {
  return process.execPath;
}

export function shippedLauncherPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "runAsLauncher.js");
}

export interface RunAsCommand {
  readonly op: "run";
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly directories?: readonly string[];
  readonly env: readonly (readonly [string, string])[];
  readonly stdin?: string;
  readonly marker: string;
  readonly nonce: string;
}

export interface RunAsMarker {
  readonly op: "reap" | "find";
  readonly marker: string;
  readonly directories?: readonly string[];
  /** The control group of the worker. Absent or null: not known, so nothing is taken for safe. */
  readonly workerCgroup?: string | null;
}

export interface RunAsProbe {
  readonly op: "probe";
  readonly paths: readonly string[];
  readonly writeDir?: string;
  readonly installPaths?: readonly string[];
  /** The control group of the worker. Absent or null: not known, so nothing is taken for safe. */
  readonly workerCgroup?: string | null;
  readonly db?: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
  };
}

export interface RunAsOpen {
  readonly op: "open";
  readonly directories: readonly string[];
}

export type RunAsFrame = RunAsCommand | RunAsMarker | RunAsProbe | RunAsOpen;

export type ProbeDb = "authenticated" | "challenged" | "unreachable" | "skipped";

/**
 * What the agent user can do with the work root. `ready`: walk through it, not
 * write it, and what the worker makes in it gets a group the agent is in.
 */
export type WorkRootProbe = "ready" | "closed" | "writable" | "wrong-group";

function isWorkRootProbe(value: unknown): value is WorkRootProbe {
  return ["ready", "closed", "writable", "wrong-group"].some((known) => known === value);
}

export interface ProbeReport {
  readonly readable: readonly string[];
  readonly db: ProbeDb;
  readonly workRoot: WorkRootProbe | "skipped";
  readonly protectedHardlinks: boolean;
  readonly unownedProcesses?: number;
  readonly unsafeProcessScope?: boolean;
  readonly dangerousGroups?: readonly string[];
  readonly groupsKnown?: boolean;
  readonly writableSockets?: readonly string[];
  readonly sudoRule?: "allowed" | "denied" | "unknown";
  readonly writableInstallPaths?: readonly string[];
  readonly wsl?: boolean;
  readonly windowsDriveReadable?: boolean | null;
  readonly windowsInteropEnabled?: boolean | null;
}

export interface WindowsAccessReport {
  readonly wsl: boolean;
  readonly driveReadable: boolean | null;
  readonly interopEnabled: boolean | null;
}

/** Pure WSL access decision shared by the run_as and same-user startup paths. */
export function windowsAccessSentence(
  report: WindowsAccessReport,
  accepted: boolean,
): { readonly kind: "refuse" | "warn"; readonly sentence: string } | null {
  if (!report.wsl) return null;
  const risk = report.driveReadable !== false || report.interopEnabled !== false;
  if (!risk) return null;
  const sentence =
    "WSL lets agents read mounted Windows drives or start Windows programs. In /etc/wsl.conf set [automount] enabled=false and [interop] enabled=false and appendWindowsPath=false, and enable hail-wsl-interop.service from deploy/systemd; then run wsl --terminate for this distribution in Windows, because WSL reads the file only at its start. To accept this access, set workspace.accept_windows_access to true";
  return { kind: accepted ? "warn" : "refuse", sentence };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlain(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function parseRun(value: Record<string, unknown>): RunAsCommand | null {
  const { command, args, cwd, env, stdin, marker, nonce, directories } = value;
  if (!isPlain(command) || command.length === 0) return null;
  if (!isPlain(cwd) || !path.isAbsolute(cwd)) return null;
  if (!isPlain(marker) || !isRunMarker(marker)) return null;
  if (!isPlain(nonce) || !/^[a-f0-9-]{36}$/u.test(nonce)) return null;
  if (
    directories !== undefined &&
    (!Array.isArray(directories) ||
      !directories.every((one) => isPlain(one) && path.isAbsolute(one)))
  )
    return null;
  if (!Array.isArray(args) || !args.every(isPlain)) return null;
  if (!Array.isArray(env)) return null;
  const pairs: [string, string][] = [];
  for (const pair of env) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isPlain(pair[0]) || !isPlain(pair[1])) {
      return null;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(pair[0])) return null;
    pairs.push([pair[0], pair[1]]);
  }
  if (stdin !== undefined && !isPlain(stdin)) return null;
  return {
    op: "run",
    command,
    args,
    cwd,
    ...(directories === undefined ? {} : { directories }),
    env: pairs,
    ...(stdin === undefined ? {} : { stdin }),
    marker,
    nonce,
  };
}

function parseProbe(value: Record<string, unknown>): RunAsProbe | null {
  const { paths, writeDir, installPaths, db, workerCgroup } = value;
  if (!Array.isArray(paths) || !paths.every((one) => isPlain(one) && path.isAbsolute(one))) {
    return null;
  }
  if (writeDir !== undefined && !(isPlain(writeDir) && path.isAbsolute(writeDir))) return null;
  if ((workerCgroup ?? null) !== null && typeof workerCgroup !== "string") return null;
  if (
    installPaths !== undefined &&
    (!Array.isArray(installPaths) ||
      !installPaths.every((one) => isPlain(one) && path.isAbsolute(one)))
  )
    return null;
  let target: RunAsProbe["db"];
  if (db !== undefined) {
    if (!isRecord(db) || !isPlain(db["host"]) || !isPlain(db["database"])) return null;
    if (!/^[\w.-]+$/u.test(db["host"]) || !/^[A-Za-z0-9_-]+$/u.test(db["database"])) return null;
    if (typeof db["port"] !== "number" || !Number.isInteger(db["port"])) return null;
    if (db["port"] < 1 || db["port"] > 65_535) return null;
    if (!isPlain(db["user"]) || !/^[A-Za-z0-9_-]+$/u.test(db["user"])) return null;
    target = { host: db["host"], port: db["port"], database: db["database"], user: db["user"] };
  }
  return {
    op: "probe",
    paths,
    ...(writeDir === undefined ? {} : { writeDir }),
    ...(installPaths === undefined ? {} : { installPaths }),
    workerCgroup: typeof workerCgroup === "string" ? workerCgroup : null,
    ...(target === undefined ? {} : { db: target }),
  };
}

/** The frame a launcher may act on, or null. Unknown operations are refused. */
export function parseFrame(text: string): RunAsFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value["op"] === "reap" || value["op"] === "find") {
    const marker = value["marker"];
    const directories = value["directories"];
    const workerCgroup = value["workerCgroup"];
    return isPlain(marker) &&
      (typeof workerCgroup === "string" || (workerCgroup ?? null) === null) &&
      isRunMarker(marker) &&
      (directories === undefined ||
        (Array.isArray(directories) &&
          directories.every((one) => isPlain(one) && path.isAbsolute(one))))
      ? {
          op: value["op"],
          marker,
          workerCgroup: typeof workerCgroup === "string" ? workerCgroup : null,
          ...(directories === undefined ? {} : { directories }),
        }
      : null;
  }
  if (value["op"] === "probe") return parseProbe(value);
  if (value["op"] === "open") {
    const directories = value["directories"];
    return Array.isArray(directories) &&
      directories.every((one) => isPlain(one) && path.isAbsolute(one))
      ? { op: "open", directories }
      : null;
  }
  if (value["op"] === "run") return parseRun(value);
  return null;
}

export function encodeFrame(frame: RunAsFrame): Buffer {
  const json = Buffer.from(JSON.stringify(frame), "utf8");
  if (json.length > MAX_FRAME_BYTES) throw new Error("the run frame is too large");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(json.length);
  return Buffer.concat([head, json]);
}

/** Postgres startup as the configured URL user, with no password field. */
export function postgresStartup(database: {
  readonly user: string;
  readonly database: string;
}): Buffer {
  const proto = Buffer.alloc(4);
  proto.writeInt32BE(196608);
  const params = Buffer.from(`user\0${database.user}\0database\0${database.database}\0\0`, "utf8");
  const body = Buffer.concat([proto, params]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(4 + body.length);
  return Buffer.concat([head, body]);
}

/** Connection target of a postgres URL. The password is dropped; the user name is retained. */
export function databaseTarget(url: string): {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return null;
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ""));
  const host = parsed.hostname;
  const user = decodeURIComponent(parsed.username);
  if (!/^[\w.-]+$/u.test(host) || !/^[A-Za-z0-9_-]+$/u.test(database)) return null;
  if (!/^[A-Za-z0-9_-]+$/u.test(user)) return null;
  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host, port, database, user };
}

export function parseProbeReport(stdout: string): ProbeReport | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value["readable"])) return null;
  if (!value["readable"].every((one) => typeof one === "string")) return null;
  const db = value["db"];
  if (db !== "authenticated" && db !== "challenged" && db !== "unreachable" && db !== "skipped") {
    return null;
  }
  const workRoot = value["workRoot"];
  if (workRoot !== "skipped" && !isWorkRootProbe(workRoot)) return null;
  if (typeof value["protectedHardlinks"] !== "boolean") return null;
  const unownedProcesses = value["unownedProcesses"];
  const unsafeProcessScope = value["unsafeProcessScope"];
  if (unsafeProcessScope !== undefined && typeof unsafeProcessScope !== "boolean") return null;
  if (
    unownedProcesses !== undefined &&
    (typeof unownedProcesses !== "number" ||
      !Number.isSafeInteger(unownedProcesses) ||
      unownedProcesses < 0)
  ) {
    return null;
  }
  const dangerousGroups = value["dangerousGroups"];
  const groupsKnown = value["groupsKnown"];
  const writableSockets = value["writableSockets"];
  const writableInstallPaths = value["writableInstallPaths"];
  const sudoRule = value["sudoRule"];
  const wsl = value["wsl"];
  const windowsDriveReadable = value["windowsDriveReadable"];
  const windowsInteropEnabled = value["windowsInteropEnabled"];
  if (
    dangerousGroups !== undefined &&
    (!Array.isArray(dangerousGroups) || !dangerousGroups.every((one) => typeof one === "string"))
  )
    return null;
  if (
    writableSockets !== undefined &&
    (!Array.isArray(writableSockets) || !writableSockets.every((one) => typeof one === "string"))
  )
    return null;
  if (
    writableInstallPaths !== undefined &&
    (!Array.isArray(writableInstallPaths) ||
      !writableInstallPaths.every((one) => typeof one === "string"))
  )
    return null;
  if (
    sudoRule !== undefined &&
    sudoRule !== "allowed" &&
    sudoRule !== "denied" &&
    sudoRule !== "unknown"
  )
    return null;
  if (wsl !== undefined && typeof wsl !== "boolean") return null;
  if (
    windowsDriveReadable !== undefined &&
    windowsDriveReadable !== null &&
    typeof windowsDriveReadable !== "boolean"
  )
    return null;
  if (
    windowsInteropEnabled !== undefined &&
    windowsInteropEnabled !== null &&
    typeof windowsInteropEnabled !== "boolean"
  )
    return null;
  return {
    readable: value["readable"],
    db,
    workRoot,
    protectedHardlinks: value["protectedHardlinks"],
    ...(typeof unownedProcesses === "number" ? { unownedProcesses } : {}),
    ...(typeof unsafeProcessScope === "boolean" ? { unsafeProcessScope } : {}),
    ...(Array.isArray(dangerousGroups) ? { dangerousGroups } : {}),
    ...(typeof groupsKnown === "boolean" ? { groupsKnown } : {}),
    ...(Array.isArray(writableSockets) ? { writableSockets } : {}),
    ...(Array.isArray(writableInstallPaths) ? { writableInstallPaths } : {}),
    ...(sudoRule === "allowed" || sudoRule === "denied" || sudoRule === "unknown"
      ? { sudoRule }
      : {}),
    ...(typeof wsl === "boolean" ? { wsl } : {}),
    ...(windowsDriveReadable === null || typeof windowsDriveReadable === "boolean"
      ? { windowsDriveReadable }
      : {}),
    ...(windowsInteropEnabled === null || typeof windowsInteropEnabled === "boolean"
      ? { windowsInteropEnabled }
      : {}),
  };
}

/**
 * What to change when the probe shows the agent is not confined. Null when
 * the probe saw no way in. A database that could not be reached counts as
 * not connected.
 */
export function runAsRefusal(report: ProbeReport): string | null {
  if (report.groupsKnown === false) {
    return "the agent user's group membership could not be checked. Restore read access to /etc/group and /proc/self/status before starting this worker";
  }
  const groups = report.dangerousGroups ?? [];
  if (groups.length > 0) {
    return `the agent user belongs to privileged group(s) ${groups.join(", ")}. Remove it from these groups before using workspace.run_as`;
  }
  const sockets = report.writableSockets ?? [];
  if (sockets.length > 0) {
    return `the agent user can write container socket(s) ${sockets.join(", ")}. Remove its access to these sockets before using workspace.run_as`;
  }
  if (report.sudoRule === "allowed") {
    return "the agent user has a sudo rule of its own. Remove that rule so it cannot change identity";
  }
  if (report.sudoRule === "unknown") {
    return "the sudo rule could not be checked. As the agent user, run sudo -n -l and confirm the exact launcher rule before starting this worker";
  }
  const install = report.writableInstallPaths ?? [];
  if (install.length > 0) {
    return `the agent user can write path(s) of the Hail installation or above its folders: ${install.join(", ")}. Make these paths owned by the worker and not writable by the agent user`;
  }
  if (report.db === "unreachable") {
    return "the database could not be checked from the agent user after retries. Restore database reachability and authentication before starting this worker";
  }
  if (report.readable.length > 0) {
    return (
      `the agent can read ${report.readable.join(", ")}. ` +
      "Change those files so only hail can read them (mode 0600, owner hail or root, " +
      "and not group-readable by a group the agent is in)"
    );
  }
  if (report.db === "authenticated") {
    return (
      "the agent can connect to the database as the configured URL user without a password. " +
      "Change pg_hba.conf so that login is not trusted"
    );
  }
  switch (report.workRoot) {
    case "closed":
    case "wrong-group":
      return (
        "the agent cannot use folders in the work root. Create the group hailwork, add both users, " +
        "give the work root that group, and chmod 2750 it so new directories keep the group"
      );
    case "writable":
      return (
        "the agent can write the work root, so it could replace the folders Hail works in. " +
        "Make the worker its owner and chmod 2750 it; Hail opens only the folders an agent needs"
      );
    case "ready":
    case "skipped":
  }
  if (!report.protectedHardlinks)
    return "the kernel must set /proc/sys/fs/protected_hardlinks to 1";
  return null;
}

/**
 * Whether `/etc/wsl.conf` switches the channel to Windows off. WSL has it on
 * when nothing is said. Stricter than WSL's own reader: quotes, a line that
 * goes on in the next one, a comment behind the value and a second, different
 * value all count as on.
 */
function interopOffInConfig(text: string): boolean {
  let section = "";
  let off = false;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (/["\\]/u.test(line)) return false;
    if (line.startsWith("[")) {
      section = (/^\[([a-z][a-z0-9]*)\]$/iu.exec(line)?.[1] ?? "").toLowerCase();
      continue;
    }
    if (section !== "interop" || !/^enabled\b/iu.test(line)) continue;
    if (!/^enabled[ \t]*=[ \t]*false$/iu.test(line)) return false;
    off = true;
  }
  return off;
}

/**
 * Whether Linux can start Windows programs under WSL. Two entries can switch
 * the starter on, so one that is off says nothing about the other. With both
 * off `/init` can still be called by its path, so `/etc/wsl.conf` has to
 * switch the channel to Windows off too. Null: not known.
 *
 * @param read the text of one file, or null when it does not exist
 */
export async function windowsInterop(
  read: (file: string) => Promise<string | null>,
): Promise<boolean | null> {
  let enabled: boolean | null = false;
  for (const name of ["WSLInterop", "WSLInterop-late"]) {
    try {
      const text = await read(`/proc/sys/fs/binfmt_misc/${name}`);
      if (text !== null && /^enabled\s*$/mu.test(text)) return true;
    } catch {
      enabled = null;
    }
  }
  try {
    const config = await read("/etc/wsl.conf");
    if (config === null || !interopOffInConfig(config)) return true;
  } catch {
    enabled = null;
  }
  return enabled;
}

/** Windows-backed 9p/drvfs mount points from `/proc/mounts` text. */
export function windowsMountPoints(text: string): readonly string[] {
  const selected: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const fields = line.trim().split(/\s+/u);
    const mountPoint = fields[1];
    const type = fields[2];
    const options = fields[3]?.split(",") ?? [];
    if (mountPoint === undefined || (type !== "9p" && type !== "drvfs")) continue;
    const decoded = mountPoint.replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    if (
      decoded === "/usr/lib/wsl/drivers" &&
      type === "9p" &&
      options.includes("ro") &&
      options.some((option) => /^aname=drivers(?:;|$)/u.test(option))
    )
      continue;
    selected.push(decoded);
  }
  return selected;
}

/** Why sudo cannot change identity when the service manager forbids it. */
export function noNewPrivilegesSentence(status: string): string | null {
  const value = /^NoNewPrivs:\s+([01])\s*$/mu.exec(status)?.[1];
  return value === "1"
    ? "systemd forbids sudo from changing user because NoNewPrivileges is active. Install deploy/systemd/hail-worker-run-as.conf in the hail-worker@agent.service.d directory and restart the agent worker"
    : null;
}

/** Home directory from `/etc/passwd` text, or null. */
export function homeFromPasswd(text: string, user: string): string | null {
  return accountFromPasswd(text, "", user)?.home ?? null;
}

export interface OsAccount {
  readonly uid: number;
  readonly gid: number;
  readonly gids: readonly number[];
  readonly home: string;
}

/** uid, primary gid, supplementary groups and home. Null when the user is not in the text. */
export function accountFromPasswd(passwd: string, groups: string, user: string): OsAccount | null {
  if (!isRunUser(user)) return null;
  let uid = -1;
  let gid = -1;
  let home = "";
  for (const line of passwd.split("\n")) {
    const [name, , uidText, gidText, , dir] = line.split(":");
    if (name !== user || dir === undefined || !dir.startsWith("/")) continue;
    uid = Number(uidText);
    gid = Number(gidText);
    home = dir;
    break;
  }
  if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) return null;
  const gids = new Set<number>([gid]);
  for (const line of groups.split("\n")) {
    const [name, , gidText, members] = line.split(":");
    if (name === undefined || gidText === undefined || members === undefined) continue;
    if (!members.split(",").includes(user)) continue;
    const groupId = Number(gidText);
    if (Number.isInteger(groupId) && groupId >= 0) gids.add(groupId);
  }
  return { uid, gid, gids: [...gids], home };
}

export { RUN_MARKER_ENV };
