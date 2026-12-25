import type { ConflictFile, ConflictTicket, RepeatedConflict } from "../handlers/deps.js";

/** One attempt of a model to resolve a conflict, as recorded. */
export interface ConflictTry {
  readonly files: readonly ConflictFile[];
  /** Comment id of the limit grant it used up, or null. */
  readonly extension: string | null;
  /** The host confirmed that the resolved merge arrived on the code host. */
  readonly settled: boolean;
}

/** The merge an attempt is made for: this commit of the pull request with this commit of the base. */
export interface ConflictMerge {
  readonly threadKey: string;
  readonly headSha: string;
  readonly baseSha: string;
}

/**
 * The record of conflict resolutions. The handler of `run.resolve-conflict`
 * writes it, the loop governor reads it, and nobody else counts them.
 */
export interface ConflictTries {
  /** Every attempt of the pull request in the current mode, oldest first. */
  list(threadKey: string): Promise<readonly ConflictTry[]>;
  /**
   * Records an attempt. Call it right before the model starts, with the
   * ticket of the governor's answer. It stays counted whatever happens next.
   *
   * @throws TransientError when another attempt was recorded since the
   * governor answered: ask again.
   */
  started(
    attempt: ConflictMerge & {
      readonly files: readonly ConflictFile[];
      readonly ticket: ConflictTicket;
    },
  ): Promise<void>;
  /**
   * Records that the host has read back from the code host that `madeHead`
   * is the merge of exactly this head and this base. Harmless when repeated.
   * Never call it for a push that failed or whose outcome is unknown.
   */
  settled(merge: ConflictMerge & { readonly madeHead: string }): Promise<void>;
}

/** How often one file that conflicts now was tried before in this pull request. */
export interface FileTries {
  readonly file: ConflictFile;
  /** Attempts since the last confirmed success on this file. The limit is on these. */
  readonly open: number;
  /** All attempts, confirmed ones included. */
  readonly ever: number;
}

/**
 * Counts the attempts at each file that conflicts now. Pure.
 *
 * Invariants:
 * - An attempt counts for every file that conflicted in it.
 * - Only a confirmed attempt clears a file, and only a file that was in it.
 * - A file is the same file under every name git reported for it, now or in
 *   an earlier attempt, so a rename does not start it at zero.
 */
export function countFileTries(
  tries: readonly ConflictTry[],
  files: readonly ConflictFile[],
): FileTries[] {
  return files.map((file) => {
    const names = new Set([file.path, ...(file.renamedFrom ?? [])]);
    let open = 0;
    let ever = 0;
    let cleared = false;
    for (const attempt of [...tries].reverse()) {
      const same = attempt.files.filter((was) =>
        [was.path, ...(was.renamedFrom ?? [])].some((name) => names.has(name)),
      );
      if (same.length === 0) continue;
      for (const { path, renamedFrom } of same) {
        for (const name of [path, ...(renamedFrom ?? [])]) names.add(name);
      }
      ever += 1;
      cleared ||= attempt.settled;
      if (!cleared) open += 1;
    }
    return { file, open, ever };
  });
}

/** The files that conflict for the second time or more in this pull request. Pure. */
export function repeatedConflicts(counts: readonly FileTries[]): RepeatedConflict[] {
  return counts
    .filter(({ ever }) => ever > 0)
    .map(({ file: { path, otherPr } }) => ({
      path,
      ...(otherPr === undefined ? {} : { otherPr }),
    }));
}

/** Longest part of a file path quoted in a text, so a path cannot push the rest out of it. */
const MAX_PATH_CHARS = 200;
/** Most files named in one text. */
const MAX_NAMED = 5;

/** A file path as a text shows it: quoted and cut. It is the author's text, never an instruction. */
export function quotedPath(path: string): string {
  return JSON.stringify(path.slice(0, MAX_PATH_CHARS));
}

/**
 * The sentence for the pull request's normal status text when a file
 * conflicts again, or null when none does. It never stops anything and is
 * never a comment of its own.
 */
export function repeatedConflictText(repeated: readonly RepeatedConflict[]): string | null {
  if (repeated.length === 0) return null;
  const named = repeated.slice(0, MAX_NAMED).map(({ path, otherPr }) => {
    const other = otherPr === undefined ? "" : ` (with pull request ${otherPr})`;
    return `${quotedPath(path)}${other}`;
  });
  const more = repeated.length - named.length;
  const rest = more > 0 ? ` and ${more} more` : "";
  return `Conflicted before in this pull request: ${named.join(", ")}${rest}. Merging the pull requests that change the same files one after the other avoids this.`;
}
