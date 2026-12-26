import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import type { FileImports } from "./imports.js";
import { exportsCode, readImports, readPageScripts } from "./imports.js";
import type { Match, Resolver } from "./resolve.js";
import { createResolver } from "./resolve.js";
import { isNamedAfter } from "./testSubject.js";

/**
 * Why a changed file is held back as a helper of the tests:
 * - `only-tests`: tests import it, or files that only tests use, and no other code;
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
/** How many files the quick look climbs before every import is read. */
const MAX_CLIMB = 25;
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
 * - A file is product code when a manifest shows its use, or when resolved
 *   imports lead from it up to a file that is used and that no foreign test
 *   imports. An index file that only tests import clears nothing.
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

  /** Hands over the text of files, a batch at a time. */
  const read = async (
    entries: readonly Entry[],
    each: (file: string, text: string) => unknown,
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
        each(file, stdoutBytes.toString("utf8", start, start + size));
      }
    }
  };

  const graph = new Map<string, FileImports>();
  /** The changed files that export working code and hold nothing a test expects. */
  const code = new Set<string>();
  const found: TestHelper[] = [];

  try {
    const all = parseTree((await run(["ls-tree", "-r", "-l", "-z", tree])).stdout);
    await read(
      all.filter(({ path: file }) => open.has(file)),
      (file, text) => {
        if (SCRIPT.test(file) && !EXPECTATION.test(file) && exportsCode(text)) code.add(file);
      },
    );
    const own = all.filter(({ path: file }) => !file.includes("node_modules/"));
    const settings = new Map<string, string>();
    await read(
      own.filter(({ path: file }) => SETTINGS.test(file)),
      (file, text) => settings.set(file, text),
    );
    const inTime = (): void => {
      if (performance.now() >= deadline) throw new LimitReached();
    };
    const resolving = createResolver(
      all.map(({ path: file }) => file),
      settings,
    );
    const resolver: Resolver = {
      match: (...link) => (inTime(), resolving.match(...link)),
      mayMatch: (...link) => (inTime(), resolving.mayMatch(...link)),
      isEntry: (file) => (inTime(), resolving.isEntry(file)),
      textsOf: (file) => (inTime(), resolving.textsOf(file)),
    };
    const readWhole = (text: string): FileImports => {
      const imports = readImports(text);
      if (!imports.complete) throw new LimitReached();
      return imports;
    };
    const sources = own.filter(
      ({ path: file, size }) => IMPORTS.test(file) && (isTest(file) || size <= MAX_PRODUCT_FILE),
    );
    const load = (entries: readonly Entry[]): Promise<void> =>
      read(
        entries.filter(({ path: file }) => !graph.has(file)),
        (file, text) =>
          graph.set(file, file.endsWith(".html") ? readPageScripts(text) : readWhole(text)),
      );
    const look = (file: string): Importers => importersOf(file, graph, resolver, isTest);

    // Most files are used by a file that names them, and so on up to an entry: look there first.
    for (const file of open) {
      const used = await climb(file, MAX_CLIMB, resolver, async (one) => {
        const texts = resolver.textsOf(one);
        const naming = await filesNaming(run, tree, texts);
        await load(sources.filter((entry) => naming.has(entry.path)));
        return look(one);
      });
      if (used) open.delete(file);
    }
    if (open.size > 0) await load(sources);
    for (const file of open) {
      const used = await climb(file, Infinity, resolver, (one) => Promise.resolve(look(one)));
      const helper = used ? null : judge(file, look(file), code.has(file));
      if (helper !== null) found.push(helper);
      open.delete(file);
    }
    return found;
  } catch (error) {
    if (!(error instanceof LimitReached)) throw error;
    const missed = [...open].map((file) => ({ path: file, basis: "limit" as const }));
    return [...found, ...missed.map((one) => ({ ...one, data: !code.has(one.path) }))];
  }
}

/** Who imports a file, by what the import shows. */
interface Importers {
  /** Files that are no test, with an import that means the file, and with one that may. */
  readonly product: readonly string[];
  readonly maybeProduct: readonly string[];
  /** Tests named after the file, and all others. */
  readonly ownTests: readonly string[];
  readonly tests: readonly string[];
  readonly maybeTests: readonly string[];
}

function importersOf(
  file: string,
  graph: ReadonlyMap<string, FileImports>,
  resolver: Resolver,
  isTest: (file: string) => boolean,
): Importers {
  const found = { product: [], maybeProduct: [], ownTests: [], tests: [], maybeTests: [] } as {
    [Key in keyof Importers]: string[];
  };
  for (const [from, imports] of graph) {
    if (from === file) continue;
    const match = matchOf(resolver, from, imports, file);
    if (match === "no") continue;
    if (!isTest(from)) found[match === "sure" ? "product" : "maybeProduct"].push(from);
    else if (isNamedAfter(from, file)) found.ownTests.push(from);
    else found[match === "sure" ? "tests" : "maybeTests"].push(from);
  }
  return found;
}

/**
 * Whether imports lead from a file up to product code: to a file a manifest
 * shows in use, or to one that nothing imports, or only tests named after it.
 * False when every way up ends at a file that other tests import, and when
 * more than `steps` files were looked at.
 */
async function climb(
  file: string,
  steps: number,
  resolver: Pick<Resolver, "isEntry">,
  look: (file: string) => Promise<Importers>,
): Promise<boolean> {
  const seen = new Set([file]);
  const next = [file];
  for (let step = 0; step < steps; step += 1) {
    const one = next.pop();
    if (one === undefined) return false;
    if (resolver.isEntry(one)) return true;
    const { product, maybeProduct, tests, maybeTests } = await look(one);
    const isTop = product.length + maybeProduct.length + tests.length + maybeTests.length === 0;
    if (one !== file && isTop) return true;
    for (const from of product) {
      if (!seen.has(from)) next.push(from);
      seen.add(from);
    }
  }
  return false;
}

/** Why a file that no product code uses is held back, or null when no test depends on it. */
function judge(file: string, by: Importers, isCode: boolean): TestHelper | null {
  const [test] = by.tests;
  const [kit] = by.product;
  const [maybe] = [...by.maybeTests, ...by.maybeProduct];
  const [own] = by.ownTests;
  const at = { path: file, data: !isCode };
  if (test === undefined && kit === undefined && by.maybeTests.length === 0) {
    return own === undefined || isCode ? null : { ...at, basis: "only-tests", importedBy: own };
  }
  // Something that cannot be resolved may show that it is product code after all.
  if (maybe !== undefined && (by.maybeProduct.length > 0 || test === undefined)) {
    return { ...at, basis: "unclear", importedBy: by.maybeProduct[0] ?? maybe };
  }
  const importedBy = test ?? kit;
  return importedBy === undefined ? null : { ...at, basis: "only-tests", importedBy };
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

/** The files that contain one of the texts. */
async function filesNaming(
  run: (args: readonly string[], more: Partial<GitRunOptions>) => Promise<{ stdout: string }>,
  tree: string,
  texts: readonly string[],
): Promise<Set<string>> {
  const patterns = texts.flatMap((text) => ["-e", text]);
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
