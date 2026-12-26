/** Effect kind of a pull request's place in the merge line: one row, {@link LINE_KEY}, whatever its head. */
export const MERGE_LINE_EFFECT = "merge-line";
export const LINE_KEY = "place";

/** A pull request that became ready earlier. */
export interface LineEntry {
  readonly threadKey: string;
  /** Null: not known yet. */
  readonly paths: readonly string[] | null;
  /** How long ago it became ready, by the store's clock. */
  readonly readyForMs: number;
}

/** What a pull request waits for. */
export interface Behind {
  readonly threadKey: string;
  readonly number: number;
  /** True when both are known to change the same file. */
  readonly shared: boolean;
  /** Its own paths, so that those who come later need not read them. */
  readonly paths: readonly string[] | null;
}

/** The pull requests that are ready to merge, per repository and base branch. */
export interface MergeLineStore {
  /**
   * Puts a pull request in the line, or keeps the place it has. Returns the
   * ones that became ready before it, oldest first. `paths` null: not read.
   *
   * Atomic per repository: of two that join at the same time, exactly one
   * sees the other. A place lasts until `leave` or a change of the base.
   */
  join(
    threadKey: string,
    at: { readonly base: string; readonly head: string; readonly paths: readonly string[] | null },
  ): Promise<readonly LineEntry[]>;
  /** Records what it waits for. False, and nothing recorded, when that one has left the line or is in that of another base branch. */
  wait(threadKey: string, behind: Behind): Promise<boolean>;
  /** Forgets which files it changes, after a new commit. It keeps its place. */
  forgetPaths(threadKey: string): Promise<void>;
  /** @returns whether it was in the line. */
  leave(threadKey: string): Promise<boolean>;
  /** The pull requests that wait for this one, each with the head it waits at. */
  behind(threadKey: string): Promise<readonly { threadKey: string; head: string }[]>;
}
