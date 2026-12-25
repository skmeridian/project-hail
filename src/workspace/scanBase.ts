import type { GitRunner, GitRunOptions } from "./git.js";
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
 * - Never true for a base that did anything but move forward.
 * - `secrets`: the commits scanned are those the head has and the base does
 *   not. When the base moves forward they stay the same or become fewer, and
 *   each is shown on its own, whatever the base is.
 * - `vulnerabilities`: the tools see the files of the head and of the commit
 *   it was branched from, with the scanner settings of the base. So that commit
 *   has to be the same, and every file of the base that can hold such a
 *   setting, each `package.json` included.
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
  const branchPoint = (base: string, other: string) => git.text(["merge-base", base, other], local);
  if ((await branchPoint(from, to)) !== from) return { secrets: false, vulnerabilities: false };
  const settings = async (sha: string): Promise<string> =>
    JSON.stringify(
      (await listTree(git, local, sha)).filter(
        ({ path }) =>
          isScannerConfig(path) || isConfigFile(path) || /(?:^|\/)package\.json$/iu.test(path),
      ),
    );
  const vulnerabilities =
    (await branchPoint(from, head)) === (await branchPoint(to, head)) &&
    (await settings(from)) === (await settings(to));
  return { secrets: true, vulnerabilities };
}
