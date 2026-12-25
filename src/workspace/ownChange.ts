import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import type { PushedFile } from "./policy.js";
import type { Insertion } from "./testChanges.js";
import { addsOnlyTests, filesOfTestScripts, importsOf, moduleOf } from "./testChanges.js";

/**
 * What the new head is compared with, so that only the run's own changes are
 * judged: the remote head, or, when the run merged the base branch in, the
 * tree a merge of the two gives by itself.
 *
 * Invariants:
 * - `baseTip` comes from the remote, never from the workspace. A merge of
 *   any other commit counts as the run's own change, all of it.
 * - A conflict the run settled is its own change.
 */
export async function comparisonTree(
  git: GitRunner,
  at: GitRunOptions,
  remoteHead: string,
  newHead: string,
  baseTip: (() => Promise<string>) | undefined,
): Promise<string> {
  if (baseTip === undefined) return remoteHead;
  const range = ["--max-count=1", "--min-parents=2", newHead, "--not", remoteHead];
  const merges = await git.run(["rev-list", ...range], { ...at, okExitCodes: [0, 128] });
  if (merges.stdout.trim() === "") return remoteHead;
  const shared = await git.run(["merge-base", newHead, await baseTip()], {
    ...at,
    okExitCodes: [0, 1],
  });
  const merged = shared.stdout.trim();
  if (merged === "" || (await git.test(["merge-base", "--is-ancestor", merged, remoteHead], at))) {
    return remoteHead;
  }
  const result = await git.run(
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", remoteHead, merged],
    { ...at, okExitCodes: [0, 1] },
  );
  const [tree = ""] = splitOutput(result.stdout, "nul");
  if (!/^[0-9a-f]{40,64}$/u.test(tree)) throw new Error("the merged tree could not be read");
  return tree;
}

/** A file taken for a test helper, and a changed test that imports it. */
export interface TestHelper {
  readonly path: string;
  readonly importedBy: string;
}

/** What a change does to the tests beyond the paths it touches. */
export interface TestFacts {
  /** Existing test files that only gained complete new tests. */
  readonly onlyNewTests: ReadonlySet<string>;
  /** Changed files that a test script names though no path rule does. */
  readonly testScripts: readonly string[];
  /** Changed files that a changed test imports and no other code uses. */
  readonly testHelpers: readonly TestHelper[];
}

/**
 * Reads {@link TestFacts} from git. `before` is the tree the change is
 * compared with; what counts as test support is decided there, so the change
 * itself cannot argue a file out of it.
 */
export async function readTestFacts(
  git: GitRunner,
  at: GitRunOptions,
  change: {
    readonly before: string;
    readonly newHead: string;
    readonly files: readonly Pick<PushedFile, "path" | "status" | "addedLines" | "deletedLines">[];
    readonly insertions: ReadonlyMap<string, readonly Insertion[]>;
    readonly isTest: (file: string) => boolean;
  },
): Promise<TestFacts> {
  const { before, newHead, files, isTest } = change;
  const read = async (tree: string, file: string): Promise<string | null> => {
    const found = await git.run(["cat-file", "blob", `${tree}:${file}`], {
      ...at,
      okExitCodes: [0, 128],
    });
    return found.exitCode === 0 ? found.stdout : null;
  };

  const onlyNewTests = new Set<string>();
  const importers = new Map<string, string>();
  for (const file of files.filter((one) => one.status !== "deleted" && isTest(one.path))) {
    const text = await read(newHead, file.path);
    if (text === null) continue;
    for (const target of importsOf(file.path, text)) importers.set(target, file.path);
    const inserted = change.insertions.get(file.path) ?? [];
    const lines = inserted.reduce((sum, { count }) => sum + count, 0);
    if (file.status !== "modified" || file.deletedLines !== 0 || file.addedLines !== lines)
      continue;
    if (addsOnlyTests(file.path, text, inserted)) onlyNewTests.add(file.path);
  }

  const testScripts: string[] = [];
  const testHelpers: TestHelper[] = [];
  for (const { path: file, status } of files) {
    if (status === "added" || isTest(file)) continue;
    if (await isCalledByTestScript(file, read, before)) {
      testScripts.push(file);
      continue;
    }
    const importedBy = importers.get(moduleOf(file));
    if (importedBy === undefined) continue;
    if (!(await isUsedOutsideTests(git, at, before, file, isTest))) {
      testHelpers.push({ path: file, importedBy });
    }
  }
  return { onlyNewTests, testScripts, testHelpers };
}

/** Whether a test script of a manifest in the file's directory or above, or at the root, names it. */
async function isCalledByTestScript(
  file: string,
  read: (tree: string, file: string) => Promise<string | null>,
  tree: string,
): Promise<boolean> {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    const manifest = path.posix.join(dir, "package.json");
    const text = await read(tree, manifest);
    if (text !== null && filesOfTestScripts(manifest, text).has(file)) return true;
    if (dir === ".") return false;
  }
}

/** Whether a file that is no test names this module, as product code does. */
async function isUsedOutsideTests(
  git: GitRunner,
  at: GitRunOptions,
  tree: string,
  file: string,
  isTest: (file: string) => boolean,
): Promise<boolean> {
  const stem = path.posix.basename(moduleOf(file)).replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
  const pattern = `["'/]${stem}(/index)?(\\.[A-Za-z]+)*["']`;
  const found = await git.run(["grep", "-l", "-z", "-I", "-E", "-e", pattern, tree, "--"], {
    ...at,
    okExitCodes: [0, 1],
  });
  return splitOutput(found.stdout, "nul")
    .map((name) => name.slice(tree.length + 1))
    .some((name) => name !== file && !name.endsWith(".md") && !isTest(name));
}
