import path from "node:path";

import { looksLikeSecret } from "../../util/redact.js";
import type { ChildEnvPlan, RunnerAuth } from "../types.js";

/** The per-job directories every child's home, temporary and cache variables point at. */
export interface JobDirs {
  readonly home: string;
  readonly tmp: string;
  readonly cache: string;
}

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
  };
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
}

/** The environment to start a child with, and the names that were refused (names only, never values). */
export interface ChildEnv {
  readonly env: Record<string, string>;
  readonly refused: readonly string[];
}

/** Variables any program needs to run at all. None of them can hold a credential by design. */
const BASE_NAMES = [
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
  ].map((name) => name.toUpperCase()),
);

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
    FORBIDDEN_NAMES.has(name.toUpperCase()) || name.toUpperCase().startsWith(FORBIDDEN_PREFIX);

  const out = new Map<string, { name: string; value: string }>();
  const refused = new Set<string>();
  const put = (name: string, value: string): void => void out.set(fold(name), { name, value });

  const inherit = (name: string, trusted: boolean): void => {
    const found = hostByName.get(fold(name));
    if (found === undefined) return;
    const ownKey = auth.mode === "api-key" && ownKeys.has(fold(name));
    const shaped = CREDENTIAL_NAME.test(name) || looksLikeSecret(found.value);
    if (forbidden(name) || stripped.has(fold(name)) || (shaped && !ownKey && !trusted)) {
      refused.add(found.name);
      return;
    }
    put(found.name, found.value);
  };

  for (const name of BASE_NAMES) inherit(name, false);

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
  for (const [name, value] of Object.entries(input.hostSet ?? {})) put(name, value);

  const env: Record<string, string> = {};
  for (const { name, value } of out.values()) env[name] = value;
  return { env, refused: [...refused].sort() };
}
