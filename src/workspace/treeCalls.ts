/**
 * Which git commands the host may run while a working tree is named. A
 * working tree holds what an agent, or a dependency's install script, left
 * there, and that can include other repositories.
 */

/**
 * The commands that may be given a working tree. None of them starts a
 * program or another git process inside it when called the way
 * {@link assertTreeCall} asks for. `test/workspace/treeCalls.test.ts` runs
 * every one of them against a tree that would show it, and fails when this
 * list and the commands it saw differ.
 */
export const TREE_COMMANDS: ReadonlySet<string> = new Set([
  "apply",
  "check-ignore",
  "checkout",
  "checkout-index",
  "clean",
  "diff-files",
  "ls-files",
  "read-tree",
  "reset",
  "update-index",
]);

/** The commands that compare. Each can leave a submodule entry out when the repository asks for it. */
const COMPARING: ReadonlySet<string> = new Set([
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "log",
  "show",
]);

const SKIP_SUBMODULES = "--ignore-submodules=all";

/** Throws when a git command must not be given a working tree. A programming error, never an answer. */
export function assertTreeCall(args: readonly string[], transfer: boolean): void {
  const command = args[0] ?? "";
  if (transfer || !TREE_COMMANDS.has(command)) {
    throw new TypeError(`git ${command} must not be given a working tree`);
  }
  // It compares files of the tree, so it would look into every repository that lies there.
  if (command === "diff-files" && !args.includes(SKIP_SUBMODULES)) {
    throw new TypeError("git diff-files must leave submodules out");
  }
}

/**
 * The arguments with what they mean for submodules said out loud. A setting
 * in the repository would otherwise count, and an option on the command line
 * is stronger than any setting.
 *
 * - A comparison shows every submodule entry. A caller that wants them left
 *   out says so; git takes the last word.
 * - A fetch and a push are for this repository alone.
 */
export function withSubmodulesSettled(args: readonly string[]): readonly string[] {
  const [command, ...rest] = args;
  if (command === undefined) return args;
  if (COMPARING.has(command)) return [command, "--ignore-submodules=none", ...rest];
  if (command === "fetch" || command === "push") {
    return [command, "--recurse-submodules=no", ...rest];
  }
  return args;
}
