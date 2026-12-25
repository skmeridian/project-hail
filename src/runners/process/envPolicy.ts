import path from "node:path";

import { looksLikeSecret } from "../../util/redact.js";
import type { ChildEnvPlan, RunnerAuth } from "../types.js";
import { isFullDirectory } from "./command.js";

/** The per-job directories every child's home, temporary and cache variables point at. */
export interface JobDirs {
  readonly home: string;
  readonly tmp: string;
  readonly cache: string;
  /**
   * An EMPTY directory git is told to look for hooks in (`core.hooksPath`).
   * The host creates it; nothing is ever put there.
   */
  readonly gitHooks: string;
  /** An EMPTY file that stands in for the user-level git configuration. */
  readonly gitConfig: string;
}

/** The directory, under a run's scratch directory, that holds the git safety files. */
export const GIT_SAFETY_DIR = "git-safety";

/**
 * The per-job directories under a run's scratch directory. The scratch
 * directory is registered in the resource ledger, so everything a child writes
 * to "its" home, temporary directory or caches is removed with the job and
 * cannot fill the disk.
 */
export function jobDirsUnder(scratchDir: string): JobDirs {
  return {
    home: path.join(scratchDir, "home"),
    tmp: path.join(scratchDir, "tmp"),
    cache: path.join(scratchDir, "cache"),
    gitHooks: path.join(scratchDir, GIT_SAFETY_DIR, "hooks"),
    gitConfig: path.join(scratchDir, GIT_SAFETY_DIR, "gitconfig"),
  };
}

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
 * The git safety block: the environment that makes every `git` an agent
 * child starts ignore the ways a checkout can make git run a program.
 *
 * Invariants:
 * - This function is the ONLY source of `GIT_CONFIG_COUNT`, the numbered
 *   `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, `GIT_CONFIG_NOSYSTEM` and
 *   `GIT_CONFIG_GLOBAL` in a child's environment. Those names are forbidden
 *   to inherited, adapter-set and caller host-set values, and
 *   {@link buildChildEnv} applies this block last, so nothing can override,
 *   extend or strip it.
 * - Configuration given this way outranks the repository's `.git/config`,
 *   so a planted `core.fsmonitor` (run by `git status` and `git diff`) or
 *   `core.hooksPath` has no effect, and `protocol.ext.allow=never` refuses
 *   the `ext::` transport that runs a command as a "remote".
 * - With hooks `off`, `core.hooksPath` names an empty directory: a real
 *   one, because the null device has no spelling that works on every host.
 * - The system and user configuration files are not read: the first is
 *   switched off and the second is an empty file. `core.sshCommand` and the
 *   like therefore come from nowhere but the repository, and the variables
 *   that would set them (`GIT_SSH_COMMAND`…) are forbidden.
 *
 * Needs git 2.32 or later; an older git ignores these variables.
 */
export function gitSafetyEnv(
  dirs: Pick<JobDirs, "gitHooks" | "gitConfig">,
  hooks: AgentGitHooks = "off",
): Readonly<Record<string, string>> {
  const settings: [string, string][] = [
    ["core.fsmonitor", "false"],
    ["protocol.ext.allow", "never"],
  ];
  if (hooks !== "repo") settings.push(["core.hooksPath", dirs.gitHooks]);
  const env: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: dirs.gitConfig,
    GIT_CONFIG_COUNT: String(settings.length),
  };
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${String(index)}`] = key;
    env[`GIT_CONFIG_VALUE_${String(index)}`] = value;
  });
  return env;
}

/** Input of {@link buildChildEnv}. */
export interface ChildEnvInput {
  /** The adapter's plan for this run. */
  readonly plan: ChildEnvPlan;
  readonly auth: RunnerAuth;
  /** The host's environment, injected (never read from `process.env` here). */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly dirs: JobDirs;
  /** Values the host itself sets for the child, such as where to write the result. */
  readonly hostSet?: Readonly<Record<string, string>>;
  /** Whether the repository's git hooks may run. Default `off`. See {@link AgentGitHooks}. */
  readonly agentGitHooks?: AgentGitHooks;
}

/** The environment to start a child with, and the names that were refused (names only, never values). */
export interface ChildEnv {
  readonly env: Record<string, string>;
  readonly refused: readonly string[];
}

/**
 * The base allowlist: variables any program needs to run at all, inherited
 * from the host for every child without an adapter having to name them.
 * None of them can hold a credential by design (and a proxy variable has its
 * user and password removed). Adapter plans may assume these are present
 * when the host has them.
 *
 * The home and temporary directory variables (`HOME`, `USERPROFILE`,
 * `APPDATA`, `LOCALAPPDATA`, `TMPDIR`, `TMP`, `TEMP`, the XDG directories and
 * the common tool caches) are ALWAYS present too, but never inherited: they
 * point at the run's own directories. `PATH` is inherited with every entry
 * that is not an absolute directory removed.
 */
export const BASE_ENV_NAMES: readonly string[] = [
  "PATH",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "SHELL",
  "USER",
  "LOGNAME",
  "USERNAME",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "ProgramData",
  "CommonProgramFiles",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** The only host-prefixed names the host itself may set for a child. */
const HOST_SET_NAMES = new Set(["HAIL_RESULT_FILE"]);

const PROXY_NAME = /^(?:https?|all|ftp)_proxy$/iu;

/**
 * A proxy address without its user and password. Proxy variables are passed
 * on so a child can reach the network at all, but a credential embedded in
 * one belongs to the host.
 */
export function withoutUserinfo(address: string): string {
  return address.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/?#]*@/iu, "$1");
}

/**
 * Names that never reach a child, whoever asks: code-host credentials, the
 * host's own database and secrets, and agents that would hand out a
 * credential on request. An adapter cannot set or inherit these.
 */
const FORBIDDEN_NAMES = new Set(
  [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GITLAB_TOKEN",
    "GITLAB_PRIVATE_TOKEN",
    "CI_JOB_TOKEN",
    "AZURE_DEVOPS_EXT_PAT",
    "SYSTEM_ACCESSTOKEN",
    "BITBUCKET_TOKEN",
    "BITBUCKET_APP_PASSWORD",
    "GITEA_TOKEN",
    "FORGEJO_TOKEN",
    "DATABASE_URL",
    "PGPASSWORD",
    "PGPASSFILE",
    "PGSERVICEFILE",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "SSH_AUTH_SOCK",
    // Ways to make git run a command or send a header of someone else's choosing.
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_PROXY_COMMAND",
    "GIT_EXTERNAL_DIFF",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    // Where git reads configuration from. Only the built-in safety block sets these.
    "GIT_CONFIG",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    // Hooks that load code into every program of a kind before it starts.
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "PYTHONSTARTUP",
    "PERL5OPT",
    "RUBYOPT",
    "BASH_ENV",
    "ENV",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "DOTNET_STARTUP_HOOKS",
  ].map((name) => name.toUpperCase()),
);

/** Numbered names of the same kind: git configuration passed through the environment. */
const FORBIDDEN_PATTERN = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/iu;

/** Every variable of the host's own configuration is forbidden too. */
const FORBIDDEN_PREFIX = "HAIL_";

/** A name that says it holds a credential. */
const CREDENTIAL_NAME =
  /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|_KEY$|_PAT$|CONNECTION_?STRING|_DSN$/iu;

/**
 * Builds the complete environment of an agent child.
 *
 * Invariants:
 * - It is an allowlist. A variable is present only because a rule named it;
 *   the host environment is never copied wholesale.
 * - No code-host credential and no host secret is ever included, not even
 *   when an adapter's plan names or sets one.
 * - An inherited variable whose name or value is credential-shaped is refused
 *   unless it is the runner's own API key variable in `api-key` mode. In
 *   `subscription` mode the API key variables are always removed, so a CLI
 *   cannot silently bill an API account.
 * - Home, temporary and cache variables point at per-job directories, so a
 *   child cannot fill the host's home or temp directory. An adapter that
 *   needs the real one (a CLI whose signed-in session lives in the home
 *   directory) must name that variable in `plan.inherit` or `plan.set`.
 * - "Strip wins": a name in `plan.strip` is absent whatever else allowed it.
 * - The forbidden list binds everyone: an inherited name, a name the plan
 *   sets and a name the host itself adds (`hostSet`) are all refused, except
 *   the few host-made names in `HOST_SET_NAMES`.
 * - An inherited proxy variable loses its user and password; `PATH` keeps
 *   only absolute directories.
 * - Every child gets the git safety block ({@link gitSafetyEnv}), applied
 *   last and from that one function only: no plan, host variable, caller
 *   addition or strip rule can change, extend or remove it.
 */
export function buildChildEnv(input: ChildEnvInput): ChildEnv {
  const { plan, auth, hostEnv, platform, dirs } = input;
  const windows = platform === "win32";
  const fold = (name: string): string => (windows ? name.toUpperCase() : name);
  const hostByName = new Map<string, { name: string; value: string }>();
  for (const [name, value] of Object.entries(hostEnv)) {
    if (value !== undefined) hostByName.set(fold(name), { name, value });
  }

  const ownKeys = new Set((auth.apiKeyEnv ?? []).map(fold));
  const stripped = new Set(plan.strip.map(fold));
  if (auth.mode === "subscription") for (const name of ownKeys) stripped.add(name);
  const forbidden = (name: string): boolean =>
    FORBIDDEN_NAMES.has(name.toUpperCase()) ||
    FORBIDDEN_PATTERN.test(name) ||
    name.toUpperCase().startsWith(FORBIDDEN_PREFIX);

  const out = new Map<string, { name: string; value: string }>();
  const refused = new Set<string>();
  const put = (name: string, value: string): void => void out.set(fold(name), { name, value });

  const inherit = (name: string, trusted: boolean): void => {
    const found = hostByName.get(fold(name));
    if (found === undefined) return;
    const ownKey = auth.mode === "api-key" && ownKeys.has(fold(name));
    const value = PROXY_NAME.test(name) ? withoutUserinfo(found.value) : found.value;
    const shaped = CREDENTIAL_NAME.test(name) || looksLikeSecret(value);
    if (forbidden(name) || stripped.has(fold(name)) || (shaped && !ownKey && !trusted)) {
      refused.add(found.name);
      return;
    }
    put(found.name, value);
  };

  for (const name of BASE_ENV_NAMES) inherit(name, false);

  // Per-job directories first, so an explicit inherit or set below can still override them.
  const posixDirs: Record<string, string> = {
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    XDG_CONFIG_HOME: path.join(dirs.home, ".config"),
    XDG_DATA_HOME: path.join(dirs.home, ".local", "share"),
    XDG_STATE_HOME: path.join(dirs.home, ".local", "state"),
  };
  const windowsDirs: Record<string, string> = {
    USERPROFILE: dirs.home,
    HOME: dirs.home,
    APPDATA: path.join(dirs.home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(dirs.home, "AppData", "Local"),
  };
  const sharedDirs: Record<string, string> = {
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
    XDG_CACHE_HOME: dirs.cache,
    npm_config_cache: path.join(dirs.cache, "npm"),
    YARN_CACHE_FOLDER: path.join(dirs.cache, "yarn"),
    PIP_CACHE_DIR: path.join(dirs.cache, "pip"),
    UV_CACHE_DIR: path.join(dirs.cache, "uv"),
    GOCACHE: path.join(dirs.cache, "go-build"),
  };
  for (const [name, value] of Object.entries({
    ...(windows ? windowsDirs : posixDirs),
    ...sharedDirs,
  })) {
    put(name, value);
  }

  // A credential prompt must never block a run.
  put("GIT_TERMINAL_PROMPT", "0");
  put("GCM_INTERACTIVE", "never");

  for (const name of [...plan.inherit, ...(auth.passthroughEnv ?? [])]) inherit(name, false);
  if (auth.configHomeEnv !== undefined) inherit(auth.configHomeEnv, true);
  if (auth.mode === "api-key") for (const name of auth.apiKeyEnv ?? []) inherit(name, false);

  for (const [name, value] of Object.entries(plan.set)) {
    if (forbidden(name) || stripped.has(fold(name))) refused.add(name);
    else put(name, value);
  }
  for (const name of stripped) {
    if (out.delete(name)) refused.add(name);
  }
  // A relative or empty PATH entry means "the working directory", which is the workspace.
  const searchPath = out.get(fold("PATH"));
  if (searchPath !== undefined) {
    const separator = windows ? ";" : ":";
    const kept = searchPath.value
      .split(separator)
      .filter((dir) => isFullDirectory(dir.replace(/^"(.*)"$/u, "$1"), windows));
    put(searchPath.name, kept.join(separator));
  }
  // The host's own additions obey the same rule: nothing forbidden, whoever asks.
  for (const [name, value] of Object.entries(input.hostSet ?? {})) {
    if (forbidden(name) && !HOST_SET_NAMES.has(name)) refused.add(name);
    else put(name, value);
  }

  // Last, and from one place: the git safety block. Its names are forbidden to everyone above,
  // so nothing of the kind can be in `out`; the sweep makes that hold even if a rule above changes.
  for (const [key, { name }] of [...out]) {
    if (/^GIT_CONFIG(?:_|$)/iu.test(name)) out.delete(key);
  }
  for (const [name, value] of Object.entries(gitSafetyEnv(dirs, input.agentGitHooks))) {
    put(name, value);
  }

  const env: Record<string, string> = {};
  for (const { name, value } of out.values()) env[name] = value;
  return { env, refused: [...refused].sort() };
}
