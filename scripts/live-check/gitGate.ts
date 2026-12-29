/**
 * What git may do for the live check. Git does not pass the request gate, so
 * this looks at the finished argument list and environment of every process
 * and refuses before one starts. Whatever is not named here is refused.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { isFullCommitId } from "../../src/util/commitId.js";
import type { Exec, ExecSpec } from "../../src/workspace/exec.js";
import { GateRefusedError } from "./fetchGate.js";
import { OWN_PREFIX, RULES_BRANCH } from "./safety.js";

/** The options `GitRunner` puts before every command. A test holds this copy to it. */
const FIXED: readonly string[] = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "credential.helper=",
  "core.autocrlf=false",
  "core.longpaths=true",
  "gc.auto=0",
  "maintenance.auto=false",
  "protocol.ext.allow=never",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "push.recurseSubmodules=no",
  "merge.renormalize=false",
  "advice.detachedHead=false",
  "commit.gpgsign=false",
  "http.sslVerify=true",
  "core.attributesFile=/dev/null",
  "http.followRedirects=false",
  "core.pager=cat",
  "core.sshCommand=",
].flatMap((setting) => ["-c", setting]);

/** The commands of one checkout, one commit by the host and one push that talk to nobody. */
const LOCAL: ReadonlySet<string> = new Set([
  ...["init", "checkout", "clean", "symbolic-ref", "rev-parse", "rev-list", "merge-base"],
  ...["read-tree", "write-tree", "update-index", "ls-files", "commit-tree", "update-ref"],
  ...["cat-file", "diff", "diff-files", "diff-tree"],
]);

/** Something git could take for another repository. */
const ADDRESS = /:\/\/|^[a-z][a-z\d+.-]*::|^[^/\\]+@[^/\\]+:/iu;
/** Options that start a program of somebody's choice, take a configuration from elsewhere or write a file anywhere. */
const FORBIDDEN: readonly string[] = [
  ...["--upload-pack", "--receive-pack", "--exec", "--ext-diff", "--textconv", "--template"],
  ...["--separate-git-dir", "--output"],
];
/** Git also takes the beginning of a long option for the whole. `--text` is an option of its own. */
function isForbidden(word: string): boolean {
  const [name = ""] = word.split("=", 1);
  if (name === "-u") return true;
  return /^--./u.test(name) && name !== "--text" && FORBIDDEN.some((long) => long.startsWith(name));
}

/** Values that must be there, as `GitRunner` sets them. */
const REQUIRED: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
};
/** Variables that name a place, which must be inside the run's own folder: see {@link placeRefusal}. */
const PLACES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_ALTERNATE_OBJECT_DIRECTORIES"] as const;
const PEOPLE = /^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)$/u;
const HEADER = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
} as const;

/** What the rule needs to know of a run. */
export interface GitScope {
  /** `owner/name` of the test repository. */
  readonly slug: string;
  readonly run: string;
  /** As the code host named it. It may be read, and is never pushed to. */
  readonly defaultBranch: string;
  /** The folder the run made for itself. */
  readonly folder: string;
  /** Whether writes are open: the same switch as the request gate's. */
  readonly writing: () => boolean;
}

export interface GitGate extends Exec {
  /** What was refused: the command and the reason, never an argument. */
  readonly refused: readonly string[];
}

const same = (actual: readonly string[], wanted: readonly string[]): boolean =>
  actual.length === wanted.length && wanted.every((word, index) => word === actual[index]);

/**
 * Where a path really is, with every link followed. What does not exist yet is
 * placed by the part that does. Null when that cannot be told.
 */
async function realPlace(place: string): Promise<string | null> {
  try {
    return await realpath(place);
  } catch {
    // A link to nothing is there, but where it leads is not known.
    const isThere = await lstat(place).then(
      () => true,
      () => false,
    );
    const parent = path.dirname(place);
    if (isThere || parent === place) return null;
    const above = await realPlace(parent);
    return above === null ? null : path.join(above, path.basename(place));
  }
}

/** Whether a path, seen from `from`, really is the folder or below it. */
async function inside(folder: string, from: string, place: string): Promise<boolean> {
  // Behind a link `..` leads elsewhere than the text says.
  if (place.split(/[/\\]/u).includes("..")) return false;
  const [root, real] = [await realPlace(folder), await realPlace(path.resolve(from, place))];
  if (root === null || real === null) return false;
  const way = path.relative(root, real);
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== "..";
}

/**
 * Why a command would work outside the run's own folder, or null. Without
 * `GIT_DIR` git looks for a repository by itself, from the working directory
 * upwards, so only `init`, which makes one, may go without it.
 */
async function placeRefusal(
  { cwd, env }: Pick<ExecSpec, "cwd" | "env">,
  [command, ...rest]: readonly string[],
  folder: string,
): Promise<string | null> {
  if (!(await inside(folder, folder, cwd)))
    return "a working directory outside the run's own folder";
  if (command !== "init" && (env["GIT_DIR"] ?? "") === "") return "the variable GIT_DIR is missing";
  for (const name of PLACES) {
    for (const place of env[name]?.split(path.delimiter) ?? []) {
      if (!(await inside(folder, cwd, place))) {
        return `the variable ${name} names a place outside the run's own folder`;
      }
    }
  }
  if (command !== "init") return null;
  const end = rest.indexOf("--");
  const [options, made] = end < 0 ? [rest, [cwd]] : [rest.slice(0, end), rest.slice(end + 1)];
  // A folder without `--` before it would not be looked at.
  if (made.length !== 1 || !options.every((word) => word.startsWith("-"))) {
    return "a new repository whose folder does not follow --";
  }
  return (await inside(folder, cwd, made[0] ?? ""))
    ? null
    : "a new repository outside the run's own folder";
}

function branchRules({ slug, run, defaultBranch }: GitScope) {
  const plain = (name: string): string => name.toLowerCase();
  const isShared = (name: string): boolean =>
    [defaultBranch, RULES_BRANCH].some((shared) => plain(shared) === plain(name));
  const own = `${OWN_PREFIX}${run}/`;
  const isOwn = (name: string): boolean =>
    name.startsWith(own) && /^[a-z0-9]+(?:[/-][a-z0-9]+)*$/u.test(name.slice(own.length));
  return { url: `https://github.com/${slug}.git`, isShared, isOwn };
}

/** Why a command that talks to the remote may not run, or null. */
function remoteRefusal(args: readonly string[], scope: GitScope): string | null {
  const { url, isShared, isOwn } = branchRules(scope);
  const [command, ...rest] = args;
  const mayRead = (ref: string): boolean => {
    const name = ref.startsWith("refs/heads/") ? ref.slice(11) : "";
    return isOwn(name) || name === scope.defaultBranch;
  };
  if (command === "ls-remote") {
    const symref = rest[0] === "--symref";
    const ref = rest[symref ? 3 : 2] ?? "";
    const wanted = symref ? ["--symref", "--", url, ref, "HEAD"] : ["--", url, ref];
    return same(rest, wanted) && mayRead(ref) ? null : "not the one shape of this command";
  }
  if (command === "fetch") {
    const spec = rest.at(-1) ?? "";
    const wanted = ["--recurse-submodules=no", "--no-tags", "--force", "--", url, spec];
    const [, source = ""] = /^\+(.+):refs\/hail\/head$/u.exec(spec) ?? [];
    return same(rest, wanted) && mayRead(source) ? null : "not the one shape of this command";
  }
  const spec = rest.at(-1) ?? "";
  const [id = "", ref = "", ...more] = spec.split(":");
  const name = ref.startsWith("refs/heads/") ? ref.slice(11) : "";
  // First and on its own, so that no change of the shape below can open it.
  if (isShared(name) || isShared(ref)) return "a push to a shared branch";
  if (!scope.writing()) return "a push before writes are open";
  const wanted = ["--recurse-submodules=no", "--no-verify", "--atomic", "--", url, spec];
  if (!same(rest, wanted)) return "not the one shape of this command";
  return isFullCommitId(id) && more.length === 0 && isOwn(name)
    ? null
    : "a push of something else than one commit to a branch of this run";
}

/** Why the environment is not the one `GitRunner` builds, or null. It names the variable, never its value. */
function envRefusal(env: ExecSpec["env"], isRemote: boolean): string | null {
  for (const [name, value] of Object.entries(REQUIRED)) {
    if (env[name] !== value) return `the variable ${name} is missing or changed`;
  }
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (upper.endsWith("_PROXY")) return `the variable ${name}, a proxy`;
    if (!upper.startsWith("GIT_") || name in REQUIRED || PEOPLE.test(name)) continue;
    if (PLACES.some((place) => place === name)) continue;
    const isHeader =
      isRemote &&
      (name === "GIT_CONFIG_VALUE_0"
        ? value.startsWith("Authorization: Basic ")
        : name in HEADER && HEADER[name as keyof typeof HEADER] === value);
    if (!isHeader) return `the variable ${name}, which is not on the list`;
  }
  return null;
}

/** Why a process may not start, or null. It reads the switch in `scope` and where paths lead. */
export async function gitRefusal(
  spec: Pick<ExecSpec, "command" | "args" | "env" | "cwd">,
  scope: GitScope,
): Promise<string | null> {
  if (spec.command !== "git") return "another program";
  const fixed = spec.args.slice(0, FIXED.length);
  const [flag, files = "", command = "", ...rest] = spec.args.slice(FIXED.length);
  const isRemote = command === "ls-remote" || command === "fetch" || command === "push";
  const wanted = `protocol.file.allow=${isRemote ? "never" : "user"}`;
  if (!same(fixed, FIXED) || flag !== "-c" || files !== wanted) return "other fixed options";
  const why = envRefusal(spec.env, isRemote);
  if (why !== null) return why;
  const place = (): Promise<string | null> => placeRefusal(spec, [command, ...rest], scope.folder);
  if (isRemote) return remoteRefusal([command, ...rest], scope) ?? (await place());
  if (!LOCAL.has(command)) return "a command that is not on the list";
  if (rest.some((word) => ADDRESS.test(word))) return "an address in a local command";
  if (rest.some(isForbidden)) return "an option that names a program, a template or an output file";
  return place();
}

/** Wraps the way git is started. A refusal throws, and is counted by its reason. */
export function createGitGate(exec: Exec, scope: GitScope): GitGate {
  const refused: string[] = [];
  return {
    refused,
    run: async (spec) => {
      const why = await gitRefusal(spec, scope);
      if (why === null) return exec.run(spec);
      refused.push(`git: ${why}`);
      throw new GateRefusedError(`the live check refused a git command: ${why}`);
    },
  };
}
