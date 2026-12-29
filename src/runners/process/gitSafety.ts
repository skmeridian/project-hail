import path from "node:path";

import { isInsideDir } from "./strays.js";

/**
 * Whether git commands an agent starts may run the repository's hooks.
 *
 * - `off` (the default): hooks are looked for in an empty directory, so none
 *   runs.
 * - `repo`: the repository's own hooks run. A hook is a program the pull
 *   request (or the agent) can write, so this is allowed only for a runner
 *   whose profile is `sandboxed`.
 */
export type AgentGitHooks = "off" | "repo";

/**
 * Who an agent's commits are made as: the bot, never a person. Supplied by
 * configuration; the address should be a no-reply form that reaches nobody.
 */
export interface AgentGitIdentity {
  readonly name: string;
  readonly email: string;
}

/** The host-made files and the identity the git safety block points git at. */
export interface GitSafetyFiles {
  /** An EMPTY directory git is told to look for hooks in. Never inside a directory the agent can write. */
  readonly hooksDir: string;
  /** An EMPTY file that stands in for the user-level git configuration. */
  readonly globalConfig: string;
  readonly identity: AgentGitIdentity;
}

/** The files of one run under the directory the host made for it. */
export function gitSafetyFilesUnder(
  hostRunDir: string,
  identity: AgentGitIdentity,
): GitSafetyFiles {
  return {
    hooksDir: path.join(hostRunDir, "hooks"),
    globalConfig: path.join(hostRunDir, "gitconfig"),
    identity,
  };
}

/**
 * A program that does nothing and succeeds, for the settings that name a
 * program git starts by itself. Git for Windows ships one too. It is found
 * through `PATH`, which holds only absolute directories of the host's.
 */
export const GIT_NO_OP_PROGRAM = "true";

/**
 * Environment variables, besides the `GIT_CONFIG…` family, that only the
 * git safety block may set: each outranks the configuration key of the same
 * purpose, so leaving one to an adapter would undo the block.
 */
export const GIT_SAFETY_ENV_NAMES: readonly string[] = [
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_PAGER",
];

/** True for a variable name only {@link gitSafetyEnv} may set. Case-insensitive, as names are on Windows. */
export function isGitSafetyName(name: string): boolean {
  const upper = name.toUpperCase();
  return /^GIT_CONFIG(?:_|$)/u.test(upper) || GIT_SAFETY_ENV_NAMES.includes(upper);
}

/**
 * The git safety block: the environment that makes every `git` an agent
 * child starts ignore the ways a checkout's configuration can make git run a
 * program, and commit as the bot.
 *
 * Invariants:
 * - This function is the ONLY source of the `GIT_CONFIG…` variables and of
 *   {@link GIT_SAFETY_ENV_NAMES} in a child's environment. Those names are
 *   forbidden to inherited, adapter-set and caller host-set values, and
 *   `buildChildEnv` applies this block last, so nothing can override, extend
 *   or strip it.
 * - Configuration given this way outranks the repository's `.git/config`
 *   and every file that one includes (`include.path`, `includeIf`): an
 *   include cannot be switched off, but a key the block sets wins wherever
 *   the planted value was written.
 * - Each key below names, in a checkout's configuration, a program git
 *   starts without being asked: `core.fsmonitor` (on `status` and `diff`),
 *   hooks (`core.hooksPath`), the editors (`commit`, `rebase -i`), the
 *   signing programs (with `commit.gpgSign`/`tag.gpgSign`, or `-S`), the
 *   credential helpers and the password prompt, the pager, and the `ext::`
 *   transport. The block replaces each with a harmless value.
 * - `user.name`/`user.email` are the bot's, so an identity written into the
 *   checkout cannot make a commit look like somebody else's.
 * - With hooks `off`, `core.hooksPath` names an empty directory: a real
 *   one, because the null device has no spelling that works on every host.
 * - The system and user configuration files are not read.
 *
 * NOT covered, because git offers no key that switches them off:
 * `diff.external` (an empty value makes `git diff` fail instead), the
 * `filter.<name>.clean/smudge/process` and `diff.<name>.textconv/command`
 * and `merge.<name>.driver` programs that a `.gitattributes` entry selects,
 * `alias.*`, URL-scoped `credential.<url>.helper`, `pager.<command>` and
 * `core.sshCommand`. A runner that lets the agent write `.git/config` AND
 * run git is therefore still not confined by this block alone.
 *
 * Needs git {@link MIN_GIT_VERSION} or later; see {@link checkGitVersion}.
 */
export function gitSafetyEnv(
  files: GitSafetyFiles,
  hooks: AgentGitHooks = "off",
  safeDirectory?: string,
): Readonly<Record<string, string>> {
  const settings: [string, string][] = [
    ["core.fsmonitor", "false"],
    ["protocol.ext.allow", "never"],
    ["user.name", files.identity.name],
    ["user.email", files.identity.email],
    ["core.editor", GIT_NO_OP_PROGRAM],
    ["sequence.editor", GIT_NO_OP_PROGRAM],
    ["core.pager", "cat"],
    // Empty: no prompt program, and an empty helper resets the list of helpers read so far.
    ["core.askPass", ""],
    ["credential.helper", ""],
    ["commit.gpgSign", "false"],
    ["tag.gpgSign", "false"],
    ["gpg.format", "openpgp"],
    ["gpg.program", GIT_NO_OP_PROGRAM],
    ["gpg.openpgp.program", GIT_NO_OP_PROGRAM],
    ["gpg.ssh.program", GIT_NO_OP_PROGRAM],
    ["gpg.x509.program", GIT_NO_OP_PROGRAM],
  ];
  if (hooks !== "repo") settings.push(["core.hooksPath", files.hooksDir]);
  // One checkout, never `*`. Git refuses a tree owned by someone else without it.
  if (
    safeDirectory !== undefined &&
    path.isAbsolute(safeDirectory) &&
    !/[\0\r\n]/u.test(safeDirectory)
  ) {
    settings.push(["safe.directory", safeDirectory]);
  }
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: files.globalConfig,
    // Each of these outranks its configuration key, so the block states both.
    GIT_EDITOR: GIT_NO_OP_PROGRAM,
    GIT_SEQUENCE_EDITOR: GIT_NO_OP_PROGRAM,
    GIT_PAGER: "cat",
    GIT_CONFIG_COUNT: String(settings.length),
  };
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${String(index)}`] = key;
    env[`GIT_CONFIG_VALUE_${String(index)}`] = value;
  });
  return env;
}

/** The oldest git that reads `GIT_CONFIG_COUNT` and `GIT_CONFIG_GLOBAL`. */
export const MIN_GIT_VERSION = "2.32";
const MIN_MAJOR = 2;
const MIN_MINOR = 32;

/** What {@link checkGitVersion} found. */
export type GitVersionCheck =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly reason: "unreadable" }
  | { readonly ok: false; readonly reason: "too-old"; readonly version: string };

/**
 * Decides from the output of `git --version` whether git honours the safety
 * block. Pure: the caller runs the probe and passes its output in.
 *
 * Invariant: fail closed. An older git ignores the block without a word, so
 * only an output that names a version of at least {@link MIN_GIT_VERSION} is
 * accepted; missing, empty or unrecognised output is `unreadable`, never a
 * pass. Accepts `\n` and `\r\n` and vendor suffixes (`2.45.1.windows.1`).
 */
export function checkGitVersion(versionOutput: string | null | undefined): GitVersionCheck {
  if (typeof versionOutput !== "string") return { ok: false, reason: "unreadable" };
  const first = versionOutput.split(/\r?\n/u)[0]?.trim() ?? "";
  const match = /^git version (\d{1,4})\.(\d{1,4})(?:\.(\d{1,4}))?(?:[.\s(-].*)?$/u.exec(first);
  if (match === null) return { ok: false, reason: "unreadable" };
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const version = `${String(major)}.${String(minor)}${match[3] === undefined ? "" : `.${match[3]}`}`;
  if (major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR)) {
    return { ok: true, version };
  }
  return { ok: false, reason: "too-old", version };
}

const NAME_OK = /^[^\p{Cc}<>]{1,100}$/u;
const EMAIL_OK = /^[^\p{Cc}\s<>]{1,200}$/u;
/** A run id that is safe as one path component on every platform. */
const RUN_ID_OK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

/** What the executor was given for the git safety block of one CLI run. */
export interface GitSafetyInput {
  /** The output of `git --version` as the caller probed it. */
  readonly gitVersion: string | undefined;
  readonly identity: AgentGitIdentity | undefined;
  /** A directory only the host writes to; the run's git safety files are made under it. */
  readonly hostScratchRoot: string | undefined;
  readonly runId: string;
  /** Every directory the agent may write to: its scratch directory, its checkout, the workspace's agent directory. */
  readonly agentWritable: readonly string[];
  readonly platform: NodeJS.Platform;
}

/** The outcome of {@link planGitSafety}: where the run's files go, or why the run must not start. */
export type GitSafetyPlan =
  | { readonly ok: true; readonly hostRunDir: string; readonly files: GitSafetyFiles }
  | { readonly ok: false; readonly problem: string };

/**
 * Validates everything the git safety block depends on, before anything is
 * created or started. Pure.
 *
 * Invariants (each failure is a refusal, never a run without the block):
 * - git is known to be new enough ({@link checkGitVersion});
 * - a bot identity was supplied and is one plain line each;
 * - a host-only directory was supplied, it is absolute, and neither it nor
 *   the run's directory under it lies inside a directory the agent can
 *   write, nor contains one (the agent could then reach it by path);
 * - the run id is a single safe path component, so the run's directory is
 *   directly under the host root.
 *
 * A problem text names what is wrong and never echoes a configured value.
 */
export function planGitSafety(input: GitSafetyInput): GitSafetyPlan {
  const no = (problem: string): GitSafetyPlan => ({ ok: false, problem });
  const version = checkGitVersion(input.gitVersion);
  if (!version.ok) {
    return no(
      version.reason === "too-old"
        ? `git ${version.version} is older than ${MIN_GIT_VERSION} and would ignore the git safety settings`
        : "the version of git on this host is not known, so the git safety settings cannot be relied on",
    );
  }
  const identity = input.identity;
  if (
    identity === undefined ||
    typeof identity.name !== "string" ||
    typeof identity.email !== "string" ||
    !NAME_OK.test(identity.name) ||
    identity.name.trim() === "" ||
    !EMAIL_OK.test(identity.email)
  ) {
    return no("no usable bot identity for agent commits is configured");
  }
  const root = input.hostScratchRoot;
  const lib = input.platform === "win32" ? path.win32 : path.posix;
  if (root === undefined || root === "" || !lib.isAbsolute(root)) {
    return no("no host-only scratch root is configured for the git safety files");
  }
  if (!RUN_ID_OK.test(input.runId)) {
    return no("the run id cannot name a directory for the git safety files");
  }
  const hostRunDir = lib.join(root, `git-safety-${input.runId}`);
  for (const dir of input.agentWritable) {
    if (isInsideDir(dir, root, input.platform) || isInsideDir(dir, hostRunDir, input.platform)) {
      return no("the host-only scratch root is inside a directory the agent can write");
    }
    if (isInsideDir(hostRunDir, dir, input.platform)) {
      return no("a directory the agent can write is inside the run's host-only directory");
    }
  }
  return {
    ok: true,
    hostRunDir,
    files: {
      hooksDir: lib.join(hostRunDir, "hooks"),
      globalConfig: lib.join(hostRunDir, "gitconfig"),
      identity: { name: identity.name, email: identity.email },
    },
  };
}
