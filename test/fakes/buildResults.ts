import type {
  BuildBundle,
  BuildResultStore,
  StoredBuildResult,
} from "../../src/core/buildResults.js";

/** An in-memory store for build result tests. */
export class MemoryBuildResults implements BuildResultStore {
  readonly rows = new Map<string, StoredBuildResult>();

  save(
    threadKey: string,
    bundled: BuildBundle,
    metadata: { readonly planDigest: string; readonly round: number },
    at: Date,
  ): Promise<void> {
    this.rows.set(`${threadKey}\0${bundled.headSha}`, {
      ...bundled,
      ...metadata,
      createdAt: new Date(at),
      bundle: new Uint8Array(bundled.bundle),
    });
    return Promise.resolve();
  }

  read(threadKey: string, commit: string): Promise<StoredBuildResult | null> {
    const found = this.rows.get(`${threadKey}\0${commit}`);
    return Promise.resolve(
      found === undefined ? null : { ...found, bundle: new Uint8Array(found.bundle) },
    );
  }
}
