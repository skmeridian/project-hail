/**
 * A repository's own rules file (`instructions.file`): what became of it for
 * one run, as the log and the review's summary say it. Pure, except the log.
 */
import type { Logger } from "../../core/types.js";
import type { ChangedFile } from "../../forge/types.js";
import { RUN_BASE_KEY } from "../prompts.js";
import type { PromptOverlay } from "../prompts.js";
import type { TrustedInstructions } from "./ports.js";

/** Where the file was looked for and what was there. */
export interface RepoInstructions {
  /** The configured path. Never a name from a pull request. */
  readonly file: string;
  /** The tip of the pull request's base branch, read for this run. */
  readonly base: string;
  readonly state: "used" | "missing" | "empty" | "too-large" | "not-text";
  /** The size of the file; null when it has none. */
  readonly bytes: number | null;
  readonly maxBytes: number;
}

/** What the prompt gets: the rules, and the base commit they are checked against. */
export function repoInstructionParts({ overlay, repoFile }: TrustedInstructions): {
  readonly run: Readonly<Record<string, string>>;
  readonly overlay: { readonly overlay?: PromptOverlay };
} {
  if (overlay === undefined) return { run: {}, overlay: {} };
  return {
    run: repoFile === undefined ? {} : { [RUN_BASE_KEY]: repoFile.base },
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
  const { file, base, state, bytes, maxBytes } = repoFile;
  log.event("instructions.file", { head: headSha, base, file, state, bytes, max_bytes: maxBytes });
}

function unused({ file, state, bytes, maxBytes }: RepoInstructions): string | null {
  const none = "so this review used no rules of the repository.";
  switch (state) {
    case "used":
      return null;
    case "missing":
      return `\`${file}\` is not on the base branch, ${none}`;
    case "empty":
      return `\`${file}\` is empty on the base branch, ${none}`;
    case "not-text":
      return `\`${file}\` is no text file on the base branch, ${none}`;
    case "too-large":
      return `\`${file}\` has ${String(bytes)} bytes and the limit is ${String(maxBytes)} (\`instructions.max_size\`), ${none} It was not cut.`;
  }
}

/**
 * The review summary, with the host's own sentences on the rules file: when
 * it was not used, and when the pull request itself changes it.
 */
export function withRepoInstructionsNote(
  summary: string,
  { repoFile }: TrustedInstructions,
  files: readonly Pick<ChangedFile, "path" | "previousPath">[],
): string {
  if (repoFile === undefined) return summary;
  const { file, base } = repoFile;
  const why = unused(repoFile);
  const changed = files.some((one) => one.path === file || one.previousPath === file);
  const old =
    why === null
      ? `It was reviewed under the rules of the base branch at ${base.slice(0, 12)}; the changed ones count once they are merged.`
      : "Its version counts once it is merged.";
  const notes = [why, changed ? `This pull request changes \`${file}\`. ${old}` : null];
  return [summary, notes.filter((note) => note !== null).join(" ")]
    .filter((part) => part !== "")
    .join("\n\n");
}
