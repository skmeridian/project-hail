/** A git bundle containing one commit and objects beyond its base. */
export interface BuildBundle {
  readonly headSha: string;
  readonly parentSha: string;
  readonly remoteSha: string;
  readonly bundle: Uint8Array;
}

/** A build result bundle bound to the plan that produced it. */
export interface StoredBuildResult extends BuildBundle {
  /** Digest of the accepted build plan. */
  readonly planDigest: string;
  /** Build round that produced this result. */
  readonly round: number;
  /** Time the result was stored. */
  readonly createdAt: Date;
}

/** Stores and reads durable issue build results, keyed by thread and commit. */
export interface BuildResultStore {
  /** Saves an accepted result with its plan identity and round. */
  save(
    threadKey: string,
    bundled: BuildBundle,
    metadata: { readonly planDigest: string; readonly round: number },
    at: Date,
  ): Promise<void>;
  /** Returns a verified stored result, or null when it is absent or damaged. */
  read(threadKey: string, commit: string): Promise<StoredBuildResult | null>;
}

/** Largest git bundle retained for one issue build. */
export const MAX_BUILD_BUNDLE_BYTES = 5 * 1024 * 1024;
