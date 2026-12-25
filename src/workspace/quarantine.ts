/**
 * Takes over the commits an agent left, from a copy of its objects that the
 * host made. The agent's object store is never given to git: it holds more
 * than objects, and the agent can change it at any moment.
 */
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { FULL_COMMIT_ID, isFullCommitId } from "../util/commitId.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { listPlain, openPlain } from "./plainFile.js";

/** How much of an agent's object store is copied before it is refused. */
export interface QuarantineLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
  /** How long git may list what commits are made of, each time it is asked. */
  readonly listMs: number;
  /** How much it may print then. An object takes 41 bytes, or 65 with SHA-256. */
  readonly listBytes: number;
}

export const QUARANTINE_LIMITS: QuarantineLimits = {
  maxFiles: 100_000,
  maxBytes: 2 * 1024 * 1024 * 1024,
  listMs: 60_000,
  listBytes: 32 * 1024 * 1024,
};

/**
 * Why a commit was not taken over:
 * - `not-plain`: the object store, or a part of it, is no plain directory or file;
 * - `limit`: it holds more, or looking through the history took more, than {@link QuarantineLimits};
 * - `unreadable`: an object is missing, damaged or not what its name says;
 * - `foreign-object`: the commits need an object that neither the agent made
 *   nor the history of a commit the host vouches for holds.
 */
export type RefusedObjects = "not-plain" | "limit" | "unreadable" | "foreign-object";

class Refused extends Error {
  readonly reason: RefusedObjects;
  constructor(reason: RefusedObjects) {
    super(reason);
    this.reason = reason;
  }
}

const LOOSE_DIR = /^[0-9a-f]{2}$/u;
const LOOSE_FILE = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/u;
const PACK = new RegExp(`^pack-${FULL_COMMIT_ID}\\.pack$`, "u");
/** Most paths that are given to git in one call. */
const MAX_PATHS = 500;

/** What {@link importAgentCommit} works on. */
export interface AgentCommit {
  /** The directory the agent's working tree is in; the agent cannot replace it. */
  readonly agentDir: string;
  /** The name of the working tree in it. */
  readonly repoName: string;
  /** A directory of the host, for the copy. */
  readonly tempDir: string;
  /** The host's own repository. */
  readonly host: GitRunOptions & { readonly gitDir: string };
  readonly sha: string;
  /** The commits whose history the host vouches for: its own head and the one that was checked out. */
  readonly vouched: readonly [string, ...string[]];
  readonly limits?: QuarantineLimits;
}

/**
 * Copies the objects a commit of the agent needs into the host's repository.
 * Gives null when it may be used, and otherwise why not.
 *
 * Invariants:
 * - Only loose objects and packs are copied, as regular files without a link
 *   on the way. Nothing else of the agent's store is read, and what is
 *   copied is the only place besides the host's own store git looks in.
 * - The id of every copied object is computed anew by the host.
 * - Everything the new commits need was copied from the agent or is in the
 *   history of a `vouched` commit. An object the host has for another reason does not
 *   count: the agent did not make it, and pushing it would publish it.
 */
export async function importAgentCommit(
  git: GitRunner,
  commit: AgentCommit,
): Promise<RefusedObjects | null> {
  const { host, sha, vouched, limits = QUARANTINE_LIMITS } = commit;
  const dir = path.join(commit.tempDir, `objects-${randomBytes(6).toString("hex")}`);
  try {
    await makeRepository(dir, vouched[0].length === 64);
    await copyObjects(commit, dir);
    const copied: GitRunOptions = {
      cwd: host.cwd,
      gitDir: dir,
      ...(host.signal === undefined ? {} : { signal: host.signal }),
    };
    for (const pack of (await listPlain(dir, "objects", "pack")) ?? []) {
      // The agent's own index is not copied: it could name objects the pack does not hold.
      await git.run(["index-pack", path.join(dir, "objects", "pack", pack)], copied);
    }
    const needs = async (env: Readonly<Record<string, string>>): Promise<Needed[]> =>
      neededObjects(
        await listObjects(git, { ...host, env }, [`${sha}^{commit}`, "--not", ...vouched], limits),
      );
    const wanted = await needs({ GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(dir, "objects") });
    const own = await transfer(git, commit, copied, dir, wanted);
    // Asked again without the copy: this is what the host has from now on.
    const left = (await needs({})).filter(({ id }) => !own.has(id));
    if (!(await areInHistory(git, host, vouched, left, limits))) return "foreign-object";
    return (await git.text(["cat-file", "-t", sha], host)) === "commit" ? null : "unreadable";
  } catch (error) {
    if (error instanceof Refused) return error.reason;
    if (error instanceof GitError && error.retryClass === "fatal") return "unreadable";
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** An empty repository without configuration of anyone but the host. */
async function makeRepository(dir: string, sha256: boolean): Promise<void> {
  await mkdir(path.join(dir, "objects", "pack"), { recursive: true });
  await mkdir(path.join(dir, "refs"));
  await writeFile(path.join(dir, "HEAD"), "ref: refs/heads/none\n", "utf8");
  const format = sha256 ? "1\n[extensions]\n\tobjectFormat = sha256\n" : "0\n";
  await writeFile(
    path.join(dir, "config"),
    `[core]\n\tbare = true\n\trepositoryformatversion = ${format}`,
    "utf8",
  );
}

async function copyObjects(commit: AgentCommit, dir: string): Promise<void> {
  const left = { ...(commit.limits ?? QUARANTINE_LIMITS) };
  const store = [commit.repoName, ".git", "objects"];
  const copy = async (folder: string, name: string): Promise<void> => {
    left.maxFiles -= 1;
    if (left.maxFiles < 0) throw new Refused("limit");
    const found = await openPlain(commit.agentDir, ...store, folder, name);
    if (found === null) throw new Refused("not-plain");
    try {
      left.maxBytes -= found.size;
      if (left.maxBytes < 0) throw new Refused("limit");
      if (found.size === 0) throw new Refused("unreadable");
      await mkdir(path.join(dir, "objects", folder), { recursive: true });
      await pipeline(
        // No more than was counted, also when the file grows.
        found.handle.createReadStream({ start: 0, end: found.size - 1, autoClose: false }),
        createWriteStream(path.join(dir, "objects", folder, name), { flags: "wx" }),
      );
    } finally {
      await found.handle.close();
    }
  };
  const folders = await listPlain(commit.agentDir, ...store);
  if (folders === null) throw new Refused("not-plain");
  for (const folder of folders) {
    const wanted = folder === "pack" ? PACK : LOOSE_DIR.test(folder) ? LOOSE_FILE : null;
    if (wanted === null) continue;
    const names = await listPlain(commit.agentDir, ...store, folder);
    if (names === null) throw new Refused("not-plain");
    for (const name of names) if (wanted.test(name)) await copy(folder, name);
  }
}

/** Runs `rev-list --objects` within the limits. What it reads can be as long as the longest history in the store. */
async function listObjects(
  git: GitRunner,
  at: GitRunOptions,
  args: readonly string[],
  { listMs, listBytes }: QuarantineLimits,
): Promise<string> {
  try {
    const options = { ...at, timeoutMs: listMs, maxOutputBytes: listBytes };
    return (await git.run(["rev-list", "--objects", ...args], options)).stdout;
  } catch (error) {
    // Ended by the host. The same history takes as much the next time.
    if (error instanceof GitError && error.exitCode === null) throw new Refused("limit");
    throw error;
  }
}

/** An object the new commits need; `at` is the path git found it at, and undefined for a commit. */
interface Needed {
  readonly id: string;
  readonly at: string | undefined;
}

function neededObjects(listed: string): Needed[] {
  return splitOutput(listed, "line").map((line) => {
    const space = line.indexOf(" ");
    return space < 0
      ? { id: line, at: undefined }
      : { id: line.slice(0, space), at: line.slice(space + 1) };
  });
}

/** Moves the wanted objects that were copied into the host's store. Gives their ids, as the host computed them. */
async function transfer(
  git: GitRunner,
  { host }: AgentCommit,
  copied: GitRunOptions,
  dir: string,
  wanted: readonly Needed[],
): Promise<ReadonlySet<string>> {
  if (wanted.length === 0) return new Set();
  const asked = await git.run(["cat-file", "--batch-check=%(objectname)"], {
    ...copied,
    stdin: `${wanted.map(({ id }) => id).join("\n")}\n`,
  });
  const present = splitOutput(asked.stdout, "line").filter((line) => !line.endsWith(" missing"));
  if (present.length === 0) return new Set();
  const name = await git.text(["pack-objects", "--quiet", path.join(dir, "new")], {
    ...copied,
    stdin: `${present.join("\n")}\n`,
  });
  if (!isFullCommitId(name)) throw new Refused("unreadable");
  const from = path.join(dir, `new-${name}`);
  await rm(`${from}.idx`, { force: true });
  // Every object's id is computed from its content, and what it points at must be there.
  await git.run(["index-pack", "--strict", `${from}.pack`], host);
  const index = await git.run(["verify-pack", "--verbose", `${from}.idx`], host);
  const own = new Set(
    splitOutput(index.stdout, "line").flatMap((line) => {
      const [id = "", type = ""] = line.split(" ");
      return /^(?:commit|tree|blob|tag)$/u.test(type) ? [id] : [];
    }),
  );
  if (!present.every((id) => own.has(id))) throw new Refused("unreadable");
  const target = path.join(host.gitDir, "objects", "pack", `pack-${name}`);
  const known = await access(`${target}.idx`).then(
    () => true,
    () => false,
  );
  // The same objects from an earlier look are left alone: a pack in use cannot be replaced everywhere.
  if (!known) {
    await rename(`${from}.pack`, `${target}.pack`);
    await rename(`${from}.idx`, `${target}.idx`);
  }
  return own;
}

/** Whether every object is reachable from one of `heads`. A commit never is: git listed it as new. */
async function areInHistory(
  git: GitRunner,
  host: GitRunOptions,
  heads: readonly string[],
  objects: readonly Needed[],
  limits: QuarantineLimits,
): Promise<boolean> {
  if (objects.some(({ at }) => at === undefined)) return false;
  const left = new Set(objects.map(({ id }) => id));
  const look = async (paths: readonly string[]): Promise<void> => {
    const at = { ...host, env: { GIT_LITERAL_PATHSPECS: "1" } };
    const args = ["--no-object-names", ...heads, ...(paths.length === 0 ? [] : ["--", ...paths])];
    const listed = await listObjects(git, at, args, limits);
    // Looked through in place: a long history has a great many.
    for (let from = 0; from < listed.length && left.size > 0;) {
      const end = listed.indexOf("\n", from);
      const next = end < 0 ? listed.length : end;
      left.delete(listed.slice(from, next));
      from = next + 1;
    }
  };
  if (left.size === 0) return true;
  // An older version is nearly always taken up again at its own path, which is quick to look through.
  const paths = [
    ...new Set(objects.flatMap(({ at }) => (at === undefined || at === "" ? [] : [at]))),
  ];
  if (paths.length > 0 && paths.length <= MAX_PATHS) await look(paths);
  if (left.size > 0) await look([]);
  return left.size === 0;
}
