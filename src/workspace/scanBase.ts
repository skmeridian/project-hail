import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import { isScannerConfig, listTree } from "./scanTrees.js";

/** Two tips of the base branch, and the head that was scanned against the first. */
export interface MovedBase {
  readonly from: string;
  readonly to: string;
  readonly head: string;
}

/**
 * Whether a scan of `head` against `to` would be given nothing that the scan
 * against `from` was not given, so that its clean result still holds.
 *
 * Invariants:
 * - Never true for a base that did anything but move forward, nor when the
 *   head and the base have other merge bases than before (there can be
 *   several).
 * - `secrets`: the commits scanned are those the head has and the base does
 *   not. The merge bases decide which these are, and each is shown on its
 *   own, whatever the base is.
 * - `vulnerabilities`: the tools see the files of the head and of the merge
 *   base, with the scanner settings of the base. So every file of the base
 *   that can hold such a setting has to be the same too, each `package.json`
 *   included.
 *
 * @param isConfigFile what configures a scanner by the operator's word
 * @throws when git cannot tell, for example because `from` is gone
 */
export async function sameScanInput(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "signal">,
  { from, to, head }: MovedBase,
  isConfigFile: (file: string) => boolean,
): Promise<{ readonly secrets: boolean; readonly vulnerabilities: boolean }> {
  for (const sha of [from, to, head]) assertFullSha(sha, "a scanned commit");
  // Fails when there is none, so unrelated histories never count as equal.
  const mergeBases = async (one: string, other: string): Promise<string> => {
    const { stdout } = await git.run(["merge-base", "--all", one, other], local);
    return splitOutput(stdout, "line").sort().join(" ");
  };
  const same =
    (await mergeBases(from, to)) === from &&
    (await mergeBases(from, head)) === (await mergeBases(to, head));
  if (!same) return { secrets: false, vulnerabilities: false };
  const settings = async (sha: string): Promise<string> =>
    JSON.stringify(
      (await listTree(git, local, sha)).filter(
        ({ path }) =>
          isScannerConfig(path) || isConfigFile(path) || /(?:^|\/)package\.json$/iu.test(path),
      ),
    );
  return { secrets: true, vulnerabilities: (await settings(from)) === (await settings(to)) };
}
