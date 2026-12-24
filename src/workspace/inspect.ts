import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { findSecrets } from "../util/redact.js";
import type { GitRunner } from "./git.js";
import { splitOutput } from "./git.js";
import type { PushedFile, PushFacts, SecretHit } from "./policy.js";

/**
 * A digest of the parts of a git directory that can make host git run code
 * or behave differently: the configuration, the attributes file and the
 * hooks. The host takes it before an agent runs and compares it afterwards;
 * a difference means the workspace is no longer trusted for host git.
 */
export async function fingerprintGitDir(repoDir: string): Promise<string> {
  const gitDir = path.join(repoDir, ".git");
  const hash = createHash("sha256");
  const add = async (label: string, file: string): Promise<void> => {
    const content = await readFile(file).catch(() => null);
    hash.update(`${label}\0${content === null ? "absent" : "present"}\0`);
    if (content !== null) hash.update(content);
  };
  await add("config", path.join(gitDir, "config"));
  await add("attributes", path.join(gitDir, "info", "attributes"));
  const hooks = (await readdir(path.join(gitDir, "hooks")).catch(() => []))
    .filter((name) => !name.endsWith(".sample"))
    .sort();
  for (const name of hooks) await add(`hook:${name}`, path.join(gitDir, "hooks", name));
  return hash.digest("hex");
}

const STATUS: Readonly<Record<string, PushedFile["status"]>> = {
  A: "added",
  M: "modified",
  D: "deleted",
  T: "type-changed",
};

/** What `readPushFacts` is told about the run. */
export interface PushFactsInput {
  readonly repoDir: string;
  readonly expectedBranch: string;
  readonly startHead: string;
  readonly remoteHead: string;
  /** The value of {@link fingerprintGitDir} taken before the agent ran. */
  readonly gitDirFingerprint: string;
  readonly signal?: AbortSignal;
}

/**
 * Reads from git everything the push policy judges. The comparison is
 * between the remote head and the local head, without rename detection, so
 * a renamed test counts as a deletion plus an addition and cannot slip past
 * the test rules. Any git failure throws: facts are never guessed.
 */
export async function readPushFacts(git: GitRunner, input: PushFactsInput): Promise<PushFacts> {
  const local = {
    cwd: input.repoDir,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  };
  const newHead = await git.text(["rev-parse", "--verify", "HEAD^{commit}"], local);
  const symbolic = await git.run(["symbolic-ref", "--short", "--quiet", "HEAD"], {
    ...local,
    okExitCodes: [0, 1],
  });
  const range = [input.remoteHead, newHead];
  const diff = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

  const raw = splitOutput(
    (await git.run([...diff, "--raw", "--no-abbrev", "-z", ...range], local)).stdout,
    "nul",
  );
  const numstat = new Map<string, { added: number | null; deleted: number | null }>();
  for (const entry of splitOutput(
    (await git.run([...diff, "--numstat", "-z", ...range], local)).stdout,
    "nul",
  )) {
    const [added = "-", deleted = "-", ...rest] = entry.split("\t");
    numstat.set(rest.join("\t"), {
      added: added === "-" ? null : Number(added),
      deleted: deleted === "-" ? null : Number(deleted),
    });
  }

  const pending: { file: Omit<PushedFile, "bytes">; blob: string | null }[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, newMode = "", , newBlob = "", letter = ""] = (raw[i] ?? "").split(" ");
    const filePath = raw[i + 1] ?? "";
    const status = STATUS[letter.charAt(0)] ?? "modified";
    const counts = numstat.get(filePath);
    pending.push({
      file: {
        path: filePath,
        status,
        mode: status === "deleted" ? null : newMode,
        addedLines: counts?.added ?? null,
        deletedLines: counts?.deleted ?? null,
      },
      // A submodule entry names a commit in another repository, not a blob here.
      blob: status === "deleted" || newMode === "160000" ? null : newBlob,
    });
  }
  const blobs = [...new Set(pending.flatMap((entry) => (entry.blob === null ? [] : [entry.blob])))];
  const sizes = new Map<string, number>();
  if (blobs.length > 0) {
    const listed = await git.run(["cat-file", "--batch-check"], {
      ...local,
      stdin: `${blobs.join("\n")}\n`,
    });
    for (const line of splitOutput(listed.stdout, "line")) {
      const [sha = "", , size = "0"] = line.split(" ");
      sizes.set(sha, Number(size));
    }
  }

  const patch = await git.run(
    [...diff, "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", ...range],
    local,
  );
  return {
    startHead: input.startHead,
    remoteHead: input.remoteHead,
    newHead,
    descendsFromStart: await git.test(
      ["merge-base", "--is-ancestor", input.startHead, newHead],
      local,
    ),
    descendsFromRemote: await git.test(
      ["merge-base", "--is-ancestor", input.remoteHead, newHead],
      local,
    ),
    branch: symbolic.exitCode === 0 ? symbolic.stdout.replace(/\r?\n$/u, "") : null,
    expectedBranch: input.expectedBranch,
    gitDirChanged: (await fingerprintGitDir(input.repoDir)) !== input.gitDirFingerprint,
    files: pending.map(({ file, blob }) => ({
      ...file,
      bytes: blob === null ? 0 : (sizes.get(blob) ?? 0),
    })),
    secrets: scanAddedLines(patch.stdout),
  };
}

/**
 * Finds secret-shaped text on the added lines of a zero-context unified
 * diff. Hunk line counts are followed exactly, so an added line that itself
 * looks like a diff header is still treated as content. Pure.
 */
export function scanAddedLines(patch: string): SecretHit[] {
  const hits: SecretHit[] = [];
  let file = "";
  let oldLeft = 0;
  let newLeft = 0;
  let lineNo = 0;
  for (const line of patch.split(/\r?\n/u)) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+") && newLeft > 0) {
        for (const secret of findSecrets(line.slice(1))) {
          hits.push({ path: file, line: lineNo, kind: secret.kind });
        }
        newLeft -= 1;
        lineNo += 1;
        continue;
      }
      if (line.startsWith("-") && oldLeft > 0) {
        oldLeft -= 1;
        continue;
      }
      if (line.startsWith("\\")) continue; // "\ No newline at end of file"
      oldLeft = 0;
      newLeft = 0;
    }
    if (line.startsWith("+++ ")) {
      file = unquotePath(line.slice(4));
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (hunk !== null) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      lineNo = Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    }
  }
  return hits;
}

/** Turns the `b/path` of a diff header into a repository path; a C-quoted name is unquoted on a best effort. */
function unquotePath(text: string): string {
  let value = text.replace(/\t$/u, "");
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\(["\\])/gu, "$1");
  }
  return value.startsWith("b/") ? value.slice(2) : value;
}
