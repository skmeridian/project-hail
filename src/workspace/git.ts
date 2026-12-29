import type { ClassifiedError, RetryClass } from "../core/types.js";
import type { GitCredentials } from "../forge/types.js";
import { absolutePathEntries } from "../util/programPath.js";
import { redact } from "../util/redact.js";
import type { Exec } from "./exec.js";
import { assertTreeCall, withSubmodulesSettled } from "./treeCalls.js";

/** Name and address recorded on commits the host itself creates (base merges). */
export interface CommitIdentity {
  readonly name: string;
  readonly email: string;
}

/** Credentials for one remote. They apply only to requests under the URL's own origin. */
export interface GitAuth {
  /** The remote's HTTPS URL, with no credentials in it. */
  readonly url: string;
  /** Omitted for a public or local remote: no header is sent at all. */
  readonly credentials?: GitCredentials;
}

/** Options for one `git` invocation. */
export interface GitRunOptions {
  readonly cwd: string;
  /**
   * The repository to operate on, named explicitly. When set, git does not
   * discover a repository from `cwd`, so a `.git` an agent left in a working
   * tree is never opened by the host.
   */
  readonly gitDir?: string;
  /**
   * The working tree that goes with `gitDir`. Only for a command that reads
   * or writes files there: it is refused with any other (`assertTreeCall`).
   */
  readonly workTree?: string;
  /** The working tree is a directory the host has just made and nobody else writes to: every command may have it. */
  readonly hostWorkTree?: true;
  /** Present only on operations that talk to the remote. */
  readonly auth?: GitAuth;
  /** True for clone, fetch, push and ls-remote: a failure is then worth retrying. */
  readonly transfer?: boolean;
  readonly timeoutMs?: number;
  readonly stdin?: string | Uint8Array;
  /** Exit codes that are answers rather than failures. Defaults to `[0]`. */
  readonly okExitCodes?: readonly number[];
  /** Extra variables for the child, such as an alternate index file. Never a credential. */
  readonly env?: Readonly<Record<string, string>>;
  /** Set on operations that create a commit. */
  readonly identity?: CommitIdentity;
  readonly signal?: AbortSignal;
  /** Ends the command when it prints more than this. The runner's own limit unless stated. */
  readonly maxOutputBytes?: number;
}

/** The outcome of a `git` invocation that ended with an accepted exit code. */
export interface GitResult {
  readonly exitCode: number;
  /** Standard output decoded as UTF-8. */
  readonly stdout: string;
  /** Standard output as bytes, for patches that may hold non-UTF-8 content. */
  readonly stdoutBytes: Buffer;
  /** Standard error with secrets removed. */
  readonly stderr: string;
}

/**
 * A failed `git` invocation. The message names the subcommand only, never
 * the arguments (they can hold untrusted branch names) and never the
 * environment, except a refused redirect: that one says the repository
 * address has changed and names `http.followRedirects`, and it keeps neither
 * address. `stderr` is redacted. Transfer failures and timeouts are
 * transient; anything else, including a refused redirect, is fatal, so a
 * logic error cannot retry forever.
 */
export class GitError extends Error implements ClassifiedError {
  readonly retryClass: RetryClass;
  readonly subcommand: string;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The output was longer than the caller takes. It will be so every time. */
  readonly tooLong: boolean;
  constructor(
    subcommand: string,
    detail: {
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly timedOut: boolean;
      readonly transient: boolean;
      readonly tooLong?: boolean;
      /** Fixed words only, added after the usual message. No address and no argument. */
      readonly note?: string;
    },
  ) {
    const how = detail.timedOut ? "timed out" : `exited with ${String(detail.exitCode)}`;
    const usual = `git ${subcommand} ${how}`;
    super(detail.note === undefined ? usual : `${usual}: ${detail.note}`);
    this.name = "GitError";
    this.subcommand = subcommand;
    this.exitCode = detail.exitCode;
    this.stderr = detail.stderr;
    this.timedOut = detail.timedOut;
    this.tooLong = detail.tooLong === true;
    this.retryClass = detail.transient ? "transient" : "fatal";
  }
}

/** What the runner needs from its host. */
export interface GitRunnerOptions {
  readonly exec: Exec;
  /**
   * The host environment to pick allowlisted variables from. Passed in so
   * that nothing here reads the ambient environment by itself.
   */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** The executable to run. Defaults to `git`, found through `PATH`. */
  readonly gitPath?: string;
  readonly defaultTimeoutMs?: number;
  readonly transferTimeoutMs?: number;
  readonly maxOutputBytes?: number;
}

// Variables a git child may inherit: how to find programs, a home and a
// temporary directory, TLS trust and proxies. Compared case-insensitively
// because Windows spells some of them differently.
const INHERITED = new Set([
  "path",
  "pathext",
  "home",
  "userprofile",
  "homedrive",
  "homepath",
  "systemroot",
  "windir",
  "comspec",
  "temp",
  "tmp",
  "tmpdir",
  "appdata",
  "localappdata",
  "programdata",
  "ssl_cert_file",
  "ssl_cert_dir",
  "git_ssl_cainfo",
  "git_exec_path",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
]);

const BASIC_PREFIX = "Authorization: Basic ";

// Git reads this spelling as "no file" on every platform, including Windows,
// so it is used on purpose and is not a POSIX path assumption.
const NO_FILE = "/dev/null";

// Applied to every invocation. A workspace is written by an agent, so host
// git must not run anything the workspace could have planted: no hooks, no
// file-system monitor, no credential helper, no prompt.
const HARDENING: readonly string[] = [
  "-c",
  `core.hooksPath=${NO_FILE}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "credential.helper=",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.longpaths=true",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "protocol.ext.allow=never",
  // Another repository inside the working tree is never fetched, checked out or pushed along.
  "-c",
  "submodule.recurse=false",
  "-c",
  "fetch.recurseSubmodules=false",
  "-c",
  "push.recurseSubmodules=no",
  // With it a merge reads the attributes of the commits it merges. Only the host says which count.
  "-c",
  "merge.renormalize=false",
  "-c",
  "advice.detachedHead=false",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "http.sslVerify=true",
  "-c",
  `core.attributesFile=${NO_FILE}`,
  // A redirect is another repository than the one the rules and the consent
  // name. `-c` is command-line configuration. This module also sets
  // `GIT_CONFIG_COUNT`, which git treats as command line too, and only for an
  // HTTP authentication header, after any `env` the caller passed. Git applies
  // those entries first and each `-c` after them, and the last value wins, so
  // this one wins over that variable and over every configuration file.
  "-c",
  "http.followRedirects=false",
  // Host git speaks HTTPS. An empty ssh command and a fixed pager mean a
  // line planted in a tree this process is about to read cannot choose either.
  "-c",
  "core.pager=cat",
  "-c",
  "core.sshCommand=",
];

/**
 * Builds the complete environment for a git child: an allowlist of host
 * variables, prompts switched off, user and system configuration ignored.
 * Credentials travel only here, as a per-origin HTTP header, never in a URL
 * and never in an argument, so they cannot appear in a process listing, in
 * `.git/config` or in a log line that prints arguments.
 */
export function buildGitEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  options: Pick<GitRunOptions, "auth" | "identity" | "env" | "gitDir" | "workTree">,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(hostEnv)) {
    const known = name.toLowerCase();
    if (value === undefined || !INHERITED.has(known)) continue;
    // Git looks for its helpers in these, and its working directory can be a checkout.
    const isSearched = known === "path" || known === "git_exec_path";
    const kept = isSearched ? absolutePathEntries(value, process.platform) : value;
    if (kept !== "" || !isSearched) env[name] = kept;
  }
  Object.assign(env, options.env ?? {});
  if (options.gitDir !== undefined) env["GIT_DIR"] = options.gitDir;
  if (options.workTree !== undefined) env["GIT_WORK_TREE"] = options.workTree;
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["GCM_INTERACTIVE"] = "never";
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_CONFIG_GLOBAL"] = NO_FILE;
  env["GIT_OPTIONAL_LOCKS"] = "0";
  // History is exactly what the objects say: no replacement refs, no grafts.
  env["GIT_NO_REPLACE_OBJECTS"] = "1";
  env["GIT_GRAFT_FILE"] = NO_FILE;
  env["LC_ALL"] = "C";
  if (options.identity !== undefined) {
    env["GIT_AUTHOR_NAME"] = options.identity.name;
    env["GIT_AUTHOR_EMAIL"] = options.identity.email;
    env["GIT_COMMITTER_NAME"] = options.identity.name;
    env["GIT_COMMITTER_EMAIL"] = options.identity.email;
  }
  if (options.auth !== undefined) {
    const header = authHeader(options.auth);
    if (header !== null) {
      env["GIT_CONFIG_COUNT"] = "1";
      env["GIT_CONFIG_KEY_0"] = `http.${header.scope}.extraheader`;
      env["GIT_CONFIG_VALUE_0"] = `${BASIC_PREFIX}${header.basic}`;
    }
  }
  return env;
}

/** The header scope and value for a remote, or null when the remote is not HTTP(S). */
function authHeader(auth: GitAuth): { scope: string; basic: string } | null {
  if (auth.credentials === undefined) return null;
  let url: URL;
  try {
    url = new URL(auth.url);
  } catch {
    return null; // A local path: nothing to authenticate.
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") {
    throw new TypeError("a remote URL must not contain credentials");
  }
  const pair = `${auth.credentials.username}:${auth.credentials.password}`;
  return {
    scope: `${url.protocol}//${url.host}/`,
    basic: Buffer.from(pair, "utf8").toString("base64"),
  };
}

/**
 * Whether git may read another repository from a local path. Not when the
 * remote has a URL; a local remote (an operator's mirror, a test) and the
 * host's own object cache may, and `user` still refuses it where the address
 * comes from a submodule.
 */
function filesProtocol(auth: GitAuth | undefined): readonly string[] {
  const remote = auth !== undefined && /^(?!file:)[a-z][a-z\d+.-]*:\/\//iu.test(auth.url);
  return ["-c", `protocol.file.allow=${remote ? "never" : "user"}`];
}

/**
 * Git's own text for a redirect it was told not to follow. The codes are the
 * ones that send a client to another address. 304 is not one of them.
 */
const REFUSED_REDIRECT =
  /(?:The requested URL returned error: |HTTP )(300|301|302|303|307|308)\b|unable to update url base from redirection/u;

/**
 * A refused redirect, as fixed words. Null when `stderr` is some other
 * failure. The new address is untrusted, so none of it is kept.
 */
function redirectFailure(
  stderr: string,
): { readonly stderr: string; readonly note: string } | null {
  if (!REFUSED_REDIRECT.test(stderr)) return null;
  const note = "the address of the repository has changed; look at http.followRedirects";
  return { stderr: note, note };
}

/** Removes the given secrets, and anything secret-shaped, from diagnostic text. */
function scrub(text: string, secrets: readonly string[]): string {
  let cleaned = text;
  for (const secret of secrets) {
    if (secret.length > 0) cleaned = cleaned.split(secret).join("[redacted]");
  }
  return redact(cleaned);
}

/**
 * Runs `git` for the host. Every invocation is an argument array (no shell),
 * gets the hardening options and the allowlisted environment, and is bounded
 * by a timeout that kills the whole process tree.
 */
export class GitRunner {
  private readonly options: GitRunnerOptions;

  constructor(options: GitRunnerOptions) {
    this.options = options;
  }

  /**
   * Runs one git command. Resolves for an accepted exit code and throws a
   * {@link GitError} otherwise. When the caller's signal aborted the run,
   * the signal's own reason is thrown so the worker classifies it.
   */
  async run(args: readonly string[], options: GitRunOptions): Promise<GitResult> {
    const subcommand = args[0] ?? "";
    const transfer = options.transfer === true;
    if (options.workTree !== undefined && options.hostWorkTree !== true) {
      assertTreeCall(args, transfer || options.auth !== undefined);
    }
    const env = buildGitEnv(this.options.hostEnv, options);
    const result = await this.options.exec.run({
      command: this.options.gitPath ?? "git",
      args: [...HARDENING, ...filesProtocol(options.auth), ...withSubmodulesSettled(args)],
      cwd: options.cwd,
      env,
      timeoutMs:
        options.timeoutMs ??
        (transfer
          ? (this.options.transferTimeoutMs ?? 20 * 60_000)
          : (this.options.defaultTimeoutMs ?? 5 * 60_000)),
      maxOutputBytes: options.maxOutputBytes ?? this.options.maxOutputBytes ?? 64 * 1024 * 1024,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.aborted) {
      const reason: unknown = options.signal?.reason;
      throw reason instanceof Error ? reason : new Error("git was aborted");
    }
    const header = env["GIT_CONFIG_VALUE_0"];
    const secrets =
      options.auth?.credentials === undefined || header === undefined
        ? []
        : [options.auth.credentials.password, header.slice(BASIC_PREFIX.length)];
    const stderr = scrub(result.launchError ?? result.stderr.toString("utf8"), secrets);
    const accepted = options.okExitCodes ?? [0];
    if (result.exitCode === null || !accepted.includes(result.exitCode)) {
      // A timeout is retried; a process that exited because of a redirect is not.
      const refused =
        result.launchError === undefined && !result.timedOut ? redirectFailure(stderr) : null;
      throw new GitError(subcommand, {
        exitCode: result.exitCode,
        stderr: refused?.stderr ?? stderr,
        timedOut: result.timedOut,
        tooLong: result.truncated,
        // A missing executable or an output overrun will not pass on its own.
        transient:
          refused === null &&
          result.launchError === undefined &&
          !result.truncated &&
          (transfer || result.timedOut),
        ...(refused === null ? {} : { note: refused.note }),
      });
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      stdoutBytes: result.stdout,
      stderr,
    };
  }

  /** Runs a command and returns its standard output without the trailing line ending. */
  async text(args: readonly string[], options: GitRunOptions): Promise<string> {
    return (await this.run(args, options)).stdout.replace(/\r?\n$/u, "");
  }

  /**
   * Runs a command whose exit code is a yes/no answer (`0` yes, `1` no), such
   * as `merge-base --is-ancestor`. Any other exit code is an error, so an
   * unreadable repository is never mistaken for "no".
   */
  async test(args: readonly string[], options: GitRunOptions): Promise<boolean> {
    const result = await this.run(args, { ...options, okExitCodes: [0, 1] });
    return result.exitCode === 0;
  }
}

/** Splits NUL-separated or line-separated git output into non-empty entries, accepting LF and CRLF. */
export function splitOutput(text: string, separator: "nul" | "line"): string[] {
  const parts = separator === "nul" ? text.split("\0") : text.split(/\r?\n/u);
  return parts.filter((part) => part.length > 0);
}
