/**
 * Tells the subject of a test from a helper of the tests by its name and
 * place. Pure.
 */
import path from "node:path";

const EXTENSION = /\.[^./]+$/u;
const MARK = /(?:[._-](?:test|spec))$/u;
const TEST_ROOT = /^(?:tests?|specs?|__tests__)$/u;
const SOURCE_ROOT = /^(?:src|lib|app|source)$/u;
/** Names that say nothing by themselves: many folders have one, so the folder has to match too. */
const GENERIC =
  /^\+?(?:index|main|mod|route|router|page|layout|template|loading|error|handler|server|client|middleware|types|utils?|helpers?|common|shared|config|constants)(?:\.|$)/u;

const foldersOf = (file: string): string[] =>
  path.posix.dirname(file) === "." ? [] : path.posix.dirname(file).split("/");
const same = (a: readonly string[], b: readonly string[]): boolean => a.join("/") === b.join("/");

/**
 * Whether a test is named after a file: the same name beside it, in a
 * `__tests__` folder beside it, or at the mirrored path under a test root,
 * as `src/a/b.ts` and `test/a/b.test.ts`. A test marks itself with `.test`
 * or `.spec`; only in `__tests__` a plain name will do. A file that lies
 * under a test root itself is part of the tests and never a subject.
 *
 * The name alone clears nothing: a shared helper may have a test of its own.
 */
export function isNamedAfter(test: string, file: string): boolean {
  const written = path.posix.basename(test).replace(EXTENSION, "");
  const name = path.posix.basename(file).replace(EXTENSION, "");
  const testDir = foldersOf(test);
  const fileDir = foldersOf(file);
  if (written.replace(MARK, "") !== name) return false;
  if (fileDir.some((folder) => TEST_ROOT.test(folder))) return false;
  if (!MARK.test(written) && !testDir.includes("__tests__")) return false;
  if (same(testDir, fileDir) || same(testDir, [...fileDir, "__tests__"])) return true;
  return testDir.some((folder, at) => {
    if (!TEST_ROOT.test(folder) || !same(testDir.slice(0, at), fileDir.slice(0, at))) return false;
    const mirrored = testDir.slice(at + 1);
    if (mirrored.length === 0 && GENERIC.test(name)) return false;
    const rest = fileDir.slice(at);
    return (
      same(mirrored, rest) || (SOURCE_ROOT.test(rest[0] ?? "") && same(mirrored, rest.slice(1)))
    );
  });
}
