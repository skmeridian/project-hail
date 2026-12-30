/** Effect kind of a pull request's place in the merge line: one row, {@link LINE_KEY}, whatever its head. */
export const MERGE_LINE_EFFECT = "merge-line";
export const LINE_KEY = "place";

/** A pull request that became ready earlier. */
export interface LineEntry {
  readonly threadKey: string;
  /** Null: not known yet. */
  readonly paths: readonly string[] | null;
  /** The commit it was at when it last asked. */
  readonly head: string;
  /** Whether it waits for another one itself. */
  readonly waits: boolean;
  /** How long it has held the others back, by the store's clock: since its turn came or, while it waits, since it last asked. */
  readonly heldForMs: number;
  /** Names this turn, for {@link MergeLineStore.drop}. */
  readonly turn: string;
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
   * ones before it, first one first: those that a person put ahead, then those
   * that became ready earlier. `paths` null: not read.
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
  /** Whether a person said that this one is not to be merged now. */
  notNow(threadKey: string): Promise<boolean>;
  /** @returns whether it was in the line. */
  leave(threadKey: string): Promise<boolean>;
  /**
   * Takes another one out of the line, as it was seen: nothing happens when it
   * asked again meanwhile, so of several that find the same thing exactly one
   * gets true. With `skipped` it is noted for the one that lost its place, and the
   * place that a person gave it is gone, so that it cannot hold the others back again.
   */
  drop(
    threadKey: string,
    seen: Pick<LineEntry, "threadKey" | "turn">,
    skipped: boolean,
  ): Promise<boolean>;
  /** The turn at which it was skipped, until it joins or leaves; null when it was not. */
  skipped(threadKey: string): Promise<string | null>;
  /** The pull requests that wait for this one, also under a former name, each with the head it waits at. */
  behind(threadKey: string): Promise<readonly { threadKey: string; head: string }[]>;
}
