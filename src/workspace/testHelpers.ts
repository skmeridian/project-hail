import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import type { FileImports } from "./imports.js";
import { exportsCode, readImports, readPageScripts } from "./imports.js";
import type { Match, Resolver } from "./resolve.js";
import { createResolver } from "./resolve.js";
import { moduleOf } from "./testChanges.js";
import { isNamedAfter } from "./testSubject.js";

/**
 * Why a changed file is held back as a helper of the tests:
 * - `only-tests`: a test imports it and no other code does;
 * - `unclear`: an import that cannot be resolved may decide it;
 * - `limit`: the repository was too large, or a file too deeply nested, to find out.
 */
export type HelperBasis = "only-tests" | "unclear" | "limit";

/** A changed file that is, or may be, a helper of the tests. */
export interface TestHelper {
  readonly path: string;
  readonly basis: HelperBasis;
  /**
   * True when it may hold what a test expects: data, a snapshot, a fixture, or
   * a module that exports only data. Also true when that cannot be decided.
   */
  readonly data: boolean;
  /** A file with the import that decided it. Absent for `limit`. */
  readonly importedBy?: string;
}

/** How much of a repository is read before the answer is "could not be determined". */
export interface HelperScanLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly maxMs: number;
}

export const HELPER_SCAN_LIMITS: HelperScanLimits = {
  maxFiles: 20_000,
  maxBytes: 64 * 1024 * 1024,
  maxMs: 20_000,
};

/** What an import can load and a change can pass to a test. */
const IMPORTABLE = /\.(?:[cm]?[jt]sx?|json|vue|svelte|astro|mdx|ya?ml|txt|csv|graphql|html)$/u;
/** Files whose imports are read. */
const IMPORTS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|html)$/u;
const SCRIPT = /\.[cm]?[jt]sx?$/u;
/** Folders and names that say a file holds what a test expects. */
const EXPECTATION =
  /(?:^|[/._-])(?:__)?(?:fixtures?|snapshots?|test-?data|goldens?|expected|expectations?)(?:__)?(?:[/._-]|$)/iu;
const SETTINGS = /(?:^|\/)(?:package|[jt]sconfig[^/]*)\.json$/u;
/** Larger product files are bundles; not reading one can only keep a file guarded. */
const MAX_PRODUCT_FILE = 1024 * 1024;
const BATCH_BYTES = 8 * 1024 * 1024;

interface Entry {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
}

/** Thrown inside the scan when a limit is reached. */
class LimitReached extends Error {}

/**
 * Finds which of the changed files are helpers of the tests, in the tree the
 * change is compared with, so the change cannot argue a file out of it.
 *
 * Invariants:
 * - Only a resolved import by a file that is no test, or a manifest that
 *   names the file as an entry, shows that a file is product code.
 * - The name decides last: a file is the subject of the tests named after it,
 *   and no helper, only when no other test imports or may import it and it
 *   exports working code (see `isNamedAfter`, `exportsCode`).
 * - An import that cannot be resolved matters only when it may mean one of
 *   the changed files.
 * - Past a limit no file is cleared: it is listed with the basis `limit`.
 */
export async function findTestHelpers(
  git: GitRunner,
  at: GitRunOptions,
  tree: string,
  changed: readonly string[],
  isTest: (file: string) => boolean,
  limits: HelperScanLimits = HELPER_SCAN_LIMITS,
): Promise<TestHelper[]> {
  const open = new Set(changed.filter((file) => IMPORTABLE.test(file) && !SETTINGS.test(file)));
  if (open.size === 0) return [];
  const deadline = performance.now() + limits.maxMs;
  const left = { files: limits.maxFiles, bytes: limits.maxBytes };

  const run = async (args: readonly string[], more: Partial<GitRunOptions> = {}) => {
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) throw new LimitReached();
    try {
      return await git.run(args, { ...at, ...more, timeoutMs });
    } catch (error) {
      if (performance.now() >= deadline && at.signal?.aborted !== true) throw new LimitReached();
      throw error;
    }
  };

  /** Hands over the text of files, a batch at a time, until `each` returns false. */
  const read = async (
    entries: readonly Entry[],
    each: (file: string, text: string) => boolean,
  ): Promise<void> => {
    for (let next = 0; next < entries.length;) {
      const batch: Entry[] = [];
      for (let size = 0; next < entries.length && size < BATCH_BYTES; next += 1) {
        const entry = entries[next];
        if (entry === undefined) break;
        left.files -= 1;
        left.bytes -= entry.size;
        if (left.files < 0 || left.bytes < 0) throw new LimitReached();
        batch.push(entry);
        size += entry.size;
      }
      const stdin = `${batch.map(({ sha }) => sha).join("\n")}\n`;
      const { stdoutBytes } = await run(["cat-file", "--batch"], { stdin });
      let from = 0;
      for (const { path: file, size } of batch) {
        const start = stdoutBytes.indexOf(10, from) + 1;
        if (start === 0) throw new Error("a file of the tree could not be read");
        from = start + size + 1;
        if (performance.now() >= deadline) throw new LimitReached();
        if (!each(file, stdoutBytes.toString("utf8", start, start + size))) return;
      }
    }
  };

  /** The files with an import that may mean a changed file; a sure one is kept over a possible one. */
  const inTests = new Map<string, { readonly from: string; readonly match: Match }>();
  const inProduct = new Map<string, string>();
  /** As `inTests`, for the tests named after the changed file. */
  const inOwnTests: typeof inTests = new Map();
  /** The changed files that export working code and hold nothing a test expects. */
  const code = new Set<string>();

  try {
    const all = parseTree((await run(["ls-tree", "-r", "-l", "-z", tree])).stdout);
    const tests = all.filter(({ path: file }) => IMPORTS.test(file) && isTest(file));
    await read(
      all.filter(({ path: file }) => open.has(file)),
      (file, text) => {
        if (SCRIPT.test(file) && !EXPECTATION.test(file) && exportsCode(text)) code.add(file);
        return true;
      },
    );

    const settings = new Map<string, string>();
    await read(
      all.filter(({ path: file }) => SETTINGS.test(file) && !file.includes("node_modules/")),
      (file, text) => settings.set(file, text).size > 0,
    );
    const inTime = (): void => {
      if (performance.now() >= deadline) throw new LimitReached();
    };
    const found = createResolver(
      all.map(({ path: file }) => file),
      settings,
    );
    const resolver: Resolver = {
      match: (...link) => (inTime(), found.match(...link)),
      mayMatch: (...link) => (inTime(), found.mayMatch(...link)),
      isEntry: (file) => (inTime(), found.isEntry(file)),
    };
    for (const file of open) if (resolver.isEntry(file)) open.delete(file);

    const sources = all.filter(
      ({ path: file }) => IMPORTS.test(file) && !file.includes("node_modules/"),
    );
    const product = sources.filter(
      ({ path: file, size }) => !isTest(file) && size <= MAX_PRODUCT_FILE,
    );
    const readWhole = (text: string): FileImports => {
      const imports = readImports(text);
      if (!imports.complete) throw new LimitReached();
      return imports;
    };
    const visitProduct = (from: string, text: string): boolean => {
      const imports = from.endsWith(".html") ? readPageScripts(text) : readWhole(text);
      for (const file of open) {
        if (file === from) continue;
        const match = matchOf(resolver, from, imports, file);
        if (match === "sure") open.delete(file);
        else if (match === "possible") inProduct.set(file, from);
      }
      return open.size > 0;
    };

    // Most changed files are imported by a file that names them: those are read first.
    const naming = await filesNaming(run, tree, open);
    await read(
      product.filter(({ path: file }) => naming.has(file)),
      visitProduct,
    );
    if (open.size === 0) return [];
    await read(
      tests.filter(({ path: file }) => !file.includes("node_modules/")),
      (from, text) => {
        const imports = readWhole(text);
        for (const file of open) {
          const seen = isNamedAfter(from, file) ? inOwnTests : inTests;
          if (seen.get(file)?.match === "sure") continue;
          const match = matchOf(resolver, from, imports, file);
          if (match !== "no") seen.set(file, { from, match });
        }
        return true;
      },
    );
    for (const file of open) {
      if (inTests.has(file)) continue;
      const own = inOwnTests.get(file);
      if (own === undefined || code.has(file)) open.delete(file);
      else inTests.set(file, own);
    }
    if (open.size === 0) return [];
    await read(
      product.filter(({ path: file }) => !naming.has(file)),
      visitProduct,
    );
  } catch (error) {
    if (!(error instanceof LimitReached)) throw error;
    return [...open].map((file) => ({ path: file, basis: "limit", data: !code.has(file) }));
  }

  return [...open].flatMap((file): TestHelper[] => {
    const test = inTests.get(file);
    if (test === undefined) return [];
    const other = inProduct.get(file);
    const data = !code.has(file);
    if (test.match === "sure" && other === undefined) {
      return [{ path: file, basis: "only-tests", data, importedBy: test.from }];
    }
    // Name the import that could not be resolved.
    const unclear = test.match === "sure" ? (other ?? test.from) : test.from;
    return [{ path: file, basis: "unclear", data, importedBy: unclear }];
  });
}

/** The strongest link from one file's imports to a changed file. */
function matchOf(resolver: Resolver, from: string, imports: FileImports, file: string): Match {
  let best: Match = "no";
  for (const specifier of imports.specifiers) {
    const match = resolver.match(from, specifier, file);
    if (match === "sure" && imports.certain) return "sure";
    if (match !== "no") best = "possible";
  }
  if (best !== "no") return best;
  return imports.computed.some((parts) => resolver.mayMatch(from, parts, file)) ? "possible" : "no";
}

/** The files that contain the name of one of the changed modules. */
async function filesNaming(
  run: (args: readonly string[], more: Partial<GitRunOptions>) => Promise<{ stdout: string }>,
  tree: string,
  changed: ReadonlySet<string>,
): Promise<Set<string>> {
  if (changed.size === 0) return new Set();
  const names = new Set([...changed].map((file) => moduleOf(file).replace(/^.*\//u, "")));
  const patterns = [...names].flatMap((name) => ["-e", name]);
  const found = await run(["grep", "-l", "-z", "-I", "-F", ...patterns, tree, "--"], {
    okExitCodes: [0, 1],
  });
  return new Set(splitOutput(found.stdout, "nul").map((name) => name.slice(tree.length + 1)));
}

/** Reads `ls-tree -r -l -z`: the regular files, with object and size. */
function parseTree(text: string): Entry[] {
  return splitOutput(text, "nul").flatMap((line) => {
    const tab = line.indexOf("\t");
    const [mode = "", , sha = "", size = "0"] = line.slice(0, tab).split(/\s+/u);
    return mode.startsWith("100") ? [{ path: line.slice(tab + 1), sha, size: Number(size) }] : [];
  });
}
