import { findSecrets } from "../util/redact.js";
import type { MergedPair } from "./conflict.js";
import { countRemovedMarkers } from "./conflict.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { readMergedBase } from "./lostBase.js";
import { comparisonTree, readTestFacts } from "./ownChange.js";
import type { LineRef, PushedFile, PushFacts, SecretHit } from "./policy.js";
import type { Insertion } from "./testChanges.js";
import { addsOnlyTests } from "./testChanges.js";

const STATUS: Readonly<Record<string, PushedFile["status"]>> = {
  A: "added",
  M: "modified",
  D: "deleted",
  T: "type-changed",
};

/** What `readPushFacts` is told about the run. */
export interface PushFactsInput {
  /** The host's git directory. The working tree is not read. */
  readonly gitDir: string;
  readonly cwd: string;
  readonly expectedBranch: string;
  /** The branch the agent's repository is on, or null. */
  readonly branch: string | null;
  readonly startHead: string;
  readonly remoteHead: string;
  /** The commit to push; its objects are already verified and in the host's git directory. */
  readonly newHead: string;
  /** Set for a push that is one merge of the base: what it is compared with holds git's markers for this pair. */
  readonly merge?: MergedPair;
  /** The blob ids of the lockfiles the host itself rebuilt in this workspace, by path. */
  readonly rebuilt?: ReadonlyMap<string, string>;
  /** Which files are tests, by the policy. */
  isTest(file: string): boolean;
  /** Whether to look for changed files the tests rely on. It reads the imports of the whole tree. */
  readonly support: boolean;
  /** Reads the tip of the base branch from the remote. Called only when the run made a merge. */
  readonly baseTip?: () => Promise<string>;
  readonly signal?: AbortSignal;
}

/**
 * Reads from the host's git directory everything the push policy judges.
 * The comparison is between the remote head and the new head, less what a
 * merge of the base branch brought in (see `comparisonTree`), without rename
 * detection, so a renamed test counts as a deletion plus an addition
 * and cannot slip past the test rules. Binary files are scanned as text.
 * Any git failure throws: facts are never guessed.
 */
export async function readPushFacts(git: GitRunner, input: PushFactsInput): Promise<PushFacts> {
  const local = {
    cwd: input.cwd,
    gitDir: input.gitDir,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  };
  const newHead = input.newHead;
  const before = await comparisonTree(git, local, input.remoteHead, newHead, input.baseTip);
  const range = [before, newHead];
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

  if (input.merge !== undefined) {
    for (const [file, counts] of numstat) {
      if (counts.deleted === null || counts.deleted === 0) continue;
      const read = async (tree: string): Promise<string> =>
        (
          await git.run(["cat-file", "blob", `${tree}:${file}`], {
            ...local,
            okExitCodes: [0, 128],
          })
        ).stdout;
      const markers = countRemovedMarkers(await read(before), await read(newHead), input.merge);
      counts.deleted = Math.max(0, counts.deleted - markers);
    }
  }

  const pending: { file: Omit<PushedFile, "bytes">; blob: string | null }[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldField = "", newMode = "", , newBlob = "", letter = ""] = (raw[i] ?? "").split(" ");
    const oldMode = oldField.replace(/^:/u, "");
    const filePath = raw[i + 1] ?? "";
    const status = STATUS[letter.charAt(0)] ?? "modified";
    const counts = numstat.get(filePath);
    pending.push({
      file: {
        path: filePath,
        status,
        mode: status === "deleted" ? null : newMode,
        oldMode: status === "added" ? null : oldMode,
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
    // `--text`: a file git considers binary is still scanned line by line.
    [...diff, "--text", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", ...range],
    local,
  );
  const scanned = scanAddedLines(patch.stdout);
  const tests = await readTestFacts(git, local, {
    ...{ before, newHead, insertions: scanned.insertions },
    files: pending.map(({ file }) => file),
    isTest: (file) => input.isTest(file),
    support: input.support,
  });
  const settled = new Set<string>();
  for (const { file } of pending) {
    if (
      input.merge === undefined ||
      file.status !== "modified" ||
      tests.onlyNewTests.has(file.path)
    )
      continue;
    if (
      input.isTest(file.path) &&
      (await keepsBothSides(git, local, file.path, newHead, input.merge))
    )
      settled.add(file.path);
  }
  const rebuiltByHost = pending.flatMap(({ file, blob }) =>
    blob !== null && input.rebuilt?.get(file.path) === blob ? [file.path] : [],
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
    branch: input.branch,
    expectedBranch: input.expectedBranch,
    files: pending.map(({ file, blob }) => ({
      ...file,
      bytes: blob === null ? 0 : (sizes.get(blob) ?? 0),
      ...(tests.onlyNewTests.has(file.path) || settled.has(file.path)
        ? { onlyNewTests: true }
        : {}),
    })),
    rebuiltByHost,
    secrets: scanned.secrets,
    disableMarkers: scanned.disableMarkers,
    testScripts: tests.testScripts,
    testHelpers: tests.testHelpers,
    mergedBase: await readMergedBase(git, local, input, input.baseTip, rebuiltByHost),
  };
}

/**
 * Whether a test file of a settled merge holds every line of both sides, and
 * beyond either side only complete tests. Two branches that each added tests
 * at the same place conflict, and git's markers may cut such a test in half:
 * read against the marked file alone, keeping both looks like a change.
 */
async function keepsBothSides(
  git: GitRunner,
  at: GitRunOptions,
  file: string,
  newHead: string,
  { ours, theirs }: MergedPair,
): Promise<boolean> {
  const found = await git.run(["cat-file", "blob", `${newHead}:${file}`], at);
  for (const side of [ours, theirs]) {
    const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--text"];
    const range = ["--unified=0", side, newHead, "--", `:(literal)${file}`];
    const { stdout } = await git.run(["diff", ...flags, ...range], at);
    const hunks = [...stdout.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)];
    // The very file of this side: nothing of it is lost.
    if (hunks.length === 0) continue;
    if (hunks.some(([, removed]) => removed !== "0")) return false;
    const inserted = hunks.map(([, , from, count]) => ({
      from: Number(from),
      count: count === undefined ? 1 : Number(count),
    }));
    if (!addsOnlyTests(file, found.stdout, inserted)) return false;
  }
  return true;
}

// Ways a test is switched off without deleting it: skip/only/todo markers of
// common test frameworks, and a bare `return` that ends a test early.
const DISABLE_MARKER =
  /\b(?:it|test|describe|context|suite|specify)\.(?:skip|only|todo)\b|\b(?:xit|xtest|xdescribe|xcontext|fit|fdescribe)\s*\(|@(?:skip|ignore|disabled)\b|\bt\.Skip(?:Now|f)?\(|\bpytest\.mark\.(?:skip|skipif|xfail)\b|\bunittest\.skip|#\[ignore\]|^\s*return\s*;?\s*$/iu;

/** What the added lines of a diff contain that the push policy cares about. */
export interface AddedLineScan {
  readonly secrets: SecretHit[];
  /** Added lines that look like a way to disable a test, in any file; the policy keeps those in test paths. */
  readonly disableMarkers: LineRef[];
  /** Per file, the hunks that insert lines and remove none. */
  readonly insertions: ReadonlyMap<string, readonly Insertion[]>;
}

/**
 * Scans the added lines of a zero-context unified diff for secret-shaped
 * text and for test-disabling markers. Hunk line counts are followed
 * exactly, so an added line that itself looks like a diff header is still
 * treated as content. Pure.
 */
export function scanAddedLines(patch: string): AddedLineScan {
  const hits: SecretHit[] = [];
  const disableMarkers: LineRef[] = [];
  const insertions = new Map<string, Insertion[]>();
  let file = "";
  let oldLeft = 0;
  let newLeft = 0;
  let lineNo = 0;
  for (const line of patch.split(/\r?\n/u)) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+") && newLeft > 0) {
        const text = line.slice(1);
        for (const secret of findSecrets(text)) {
          hits.push({ path: file, line: lineNo, kind: secret.kind });
        }
        if (DISABLE_MARKER.test(text)) disableMarkers.push({ path: file, line: lineNo });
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
      if (oldLeft === 0) {
        insertions.set(file, [...(insertions.get(file) ?? []), { from: lineNo, count: newLeft }]);
      }
    }
  }
  return { secrets: hits, disableMarkers, insertions };
}

/** Turns the `b/path` of a diff header into a repository path; a C-quoted name is unquoted on a best effort. */
function unquotePath(text: string): string {
  let value = text.replace(/\t$/u, "");
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).replace(/\\(["\\])/gu, "$1");
  }
  return value.startsWith("b/") ? value.slice(2) : value;
}
