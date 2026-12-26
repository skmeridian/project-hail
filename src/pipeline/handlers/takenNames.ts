/**
 * New files whose name or number the base branch has given away meanwhile:
 * a fact the host finds, tells the reviewer and reports itself. Pure.
 */
import type { DataBlock } from "../prompts.js";
import type { Finding } from "../types.js";
import type { TakenName } from "./ports.js";

/** More are only counted: a finding and a prompt stay short. */
const MAX_NAMED = 20;

/** Host text for the instruction section, only beside the list itself. */
export const TAKEN_NAMES_NOTE = `## Names already taken on the base branch

"Names taken on the base branch" lists new files of this change whose path, or whose leading number in the same folder, the base branch already uses. The diff does not show that. Hail reports it as a MINOR finding, so do not repeat it. Report a finding of your own only when the clash breaks something here, for example when two migrations with one number cannot both be applied.`;

const lineOf = ({ path, takenBy }: TakenName): string =>
  path === takenBy ? `- ${path}: this file exists there` : `- ${path}: ${takenBy} has the number`;

const listOf = (taken: readonly TakenName[]): string => {
  const more = taken.length - MAX_NAMED;
  return [
    ...taken.slice(0, MAX_NAMED).map(lineOf),
    ...(more > 0 ? [`- and ${String(more)} more`] : []),
  ].join("\n");
};

/** The list as untrusted data. None when no name is taken. */
export function takenNamesBlocks(taken: readonly TakenName[]): DataBlock[] {
  return taken.length === 0 ? [] : [{ kind: "taken-names", text: listOf(taken), maxChars: 4_000 }];
}

/**
 * The host's own finding, or none. It is one finding however many names are
 * taken, and MINOR: the host sees the clash, not whether it breaks anything,
 * so it never turns a verdict.
 */
export function takenNamesFindings(
  taken: readonly TakenName[],
  others: readonly Pick<Finding, "id">[],
): Finding[] {
  const [first] = taken;
  if (first === undefined) return [];
  const used = new Set(others.map(({ id }) => id));
  let number = 1;
  while (used.has(`N${String(number)}`)) number += 1;
  return [
    {
      ...{ id: `N${String(number)}`, severity: "MINOR", category: "other", file: first.path },
      title: "The base branch already uses the name or number of a new file",
      body: `Found by comparing file names, not by the reviewer:\n\n${listOf(taken)}\n\nRename the new file if the two must not share it.`,
    },
  ];
}
