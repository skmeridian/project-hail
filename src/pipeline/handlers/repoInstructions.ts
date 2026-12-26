/**
 * A repository's own rules file (`instructions.file`): what became of it for
 * one run, as the log and the review's summary say it. Pure, except the log.
 */
import type { Logger } from "../../core/types.js";
import type { ChangedFile } from "../../forge/types.js";
import { inlineName } from "../gate/predicateKit.js";
import { RUN_RULES_KEY } from "../prompts.js";
import type { PromptOverlay } from "../prompts.js";
import type { TrustedInstructions } from "./ports.js";

/** Where the file was looked for and what was there. */
export interface RepoInstructions {
  /** The configured path. Never a name from a pull request. */
  readonly file: string;
  /** The branch it was read from: the default branch, or one that Hail merges into. */
  readonly branch: string;
  /** Whether the pull request points at some other branch, whose rules do not count. */
  readonly otherBranch: boolean;
  /** The tip of `branch`, read for this run. */
  readonly commit: string;
  /** `is-head`: the branch points at the commit under review. */
  readonly state: "used" | "missing" | "empty" | "too-large" | "not-text" | "is-head";
  /** The size of the file; null when it has none. */
  readonly bytes: number | null;
  readonly maxBytes: number;
}

/** What the prompt gets: the rules, and the commit they are checked against. */
export function repoInstructionParts({ overlay, repoFile }: TrustedInstructions): {
  readonly run: Readonly<Record<string, string>>;
  readonly overlay: { readonly overlay?: PromptOverlay };
} {
  if (overlay === undefined) return { run: {}, overlay: {} };
  return {
    run: repoFile === undefined ? {} : { [RUN_RULES_KEY]: repoFile.commit },
    overlay: { overlay },
  };
}

/** Logs whether the file was used. Never logs its text. */
export function logRepoInstructions(
  log: Pick<Logger, "event">,
  { repoFile }: TrustedInstructions,
  headSha: string,
): void {
  if (repoFile === undefined) return;
  const { file, branch, commit, state, bytes, maxBytes } = repoFile;
  log.event("instructions.file", {
    ...{ head: headSha, branch, commit, file, state, bytes, max_bytes: maxBytes },
  });
}

function unused(read: RepoInstructions): string | null {
  const { file, state, bytes, maxBytes } = read;
  const branch = inlineName(read.branch);
  const none = "so this review used no rules of the repository.";
  switch (state) {
    case "used":
      return null;
    case "missing":
      return `\`${file}\` is not on ${branch}, ${none}`;
    case "empty":
      return `\`${file}\` is empty on ${branch}, ${none}`;
    case "not-text":
      return `\`${file}\` is no text file on ${branch}, ${none}`;
    case "is-head":
      return `${branch} points at the commit under review, ${none}`;
    case "too-large":
      return `\`${file}\` has ${String(bytes)} bytes on ${branch} and the limit is ${String(maxBytes)} (\`instructions.max_size\`), ${none} It was not cut.`;
  }
}

/**
 * The review summary, with the host's own sentences on the rules file: when
 * it was not used, when it came from another branch than the pull request's
 * base, and when the pull request itself changes it.
 */
export function withRepoInstructionsNote(
  summary: string,
  { repoFile }: TrustedInstructions,
  files: readonly Pick<ChangedFile, "path" | "previousPath">[],
): string {
  if (repoFile === undefined) return summary;
  const { file, commit, otherBranch } = repoFile;
  const branch = inlineName(repoFile.branch);
  const why = unused(repoFile);
  const changed = files.some((one) => one.path === file || one.previousPath === file);
  const old =
    why === null
      ? `It was reviewed under the rules of ${branch} at ${commit.slice(0, 12)}; the changed ones count once they are merged.`
      : "Its version counts once it is merged.";
  const other =
    why === null && otherBranch
      ? `Hail does not merge into the base branch of this pull request, so the rules in \`${file}\` of ${branch} count.`
      : null;
  const notes = [why, other, changed ? `This pull request changes \`${file}\`. ${old}` : null];
  return [summary, notes.filter((note) => note !== null).join(" ")]
    .filter((part) => part !== "")
    .join("\n\n");
}
