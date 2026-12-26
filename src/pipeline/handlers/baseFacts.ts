/** Whether a pull request points at a branch Hail merges into, and what it is stacked on when it does not. */
import type { CodeHost, PullRequest } from "../../forge/types.js";
import type { BaseInput } from "../gate/inputs.js";

/**
 * The branch whose workflow files say which checks of a pull request into
 * `baseBranch` count: its own base when the operator listed it as one to merge
 * into (`merge.base_branches`), and otherwise the default branch (`{}`). Pure.
 *
 * Invariant: a branch that is not listed is never compared with. Whoever may
 * push could change a workflow on it, and with it what a check proves.
 */
export function comparedBase(
  baseBranch: string,
  listed: readonly string[],
): { readonly baseBranch?: string } {
  return listed.includes(baseBranch) ? { baseBranch } : {};
}

/**
 * Reads what the gate needs to know about the base of `pull`: the default
 * branch, and for any other branch the open pull request that has it as its
 * head.
 *
 * Invariants:
 * - Read from the code host at every call. A failed read throws, and the gate
 *   never takes that for a branch it may merge into.
 * - Names are compared exactly. `listed` adds to the default branch.
 * - A fork's branch of the same name is not the base branch.
 */
export async function readBase(
  host: Pick<CodeHost, "prs" | "repo">,
  pull: PullRequest,
  listed: readonly string[],
): Promise<BaseInput> {
  const { baseBranch: branch, ref } = pull;
  if (listed.includes(branch)) return { branch, mergesInto: true, stackedOn: null };
  if ((await host.repo.defaultBranch(ref.repo)) === branch) {
    return { branch, mergesInto: true, stackedOn: null };
  }
  const open = await host.prs.list(ref.repo, { state: "open", headBranch: branch });
  const parents = open
    .filter((other) => other.headBranch === branch && !other.headIsFork)
    .map((other) => other.ref.number)
    .filter((number) => number !== ref.number);
  return { branch, mergesInto: false, stackedOn: parents.length > 0 ? Math.min(...parents) : null };
}
