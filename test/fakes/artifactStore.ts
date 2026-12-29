import type {
  ArtifactStore,
  NewPreservedWork,
  PreservedWorkEntry,
} from "../../src/core/artifacts.js";
import { isSettledConflict, sha256Hex } from "../../src/core/artifacts.js";

/**
 * In-memory preserved-work store with the same observable behaviour as the
 * Postgres one; both run the shared contract suite.
 */
export class FakeArtifactStore implements ArtifactStore {
  private readonly entries = new Map<string, PreservedWorkEntry>();
  /** Patch bytes by id; a test may overwrite one to simulate damage. */
  readonly patches = new Map<string, Uint8Array>();

  save(work: NewPreservedWork): Promise<PreservedWorkEntry> {
    const existing = [...this.entries.values()].find(
      (entry) => entry.runId === work.runId || entry.id === work.id,
    );
    if (existing !== undefined) {
      if (existing.runId !== work.runId) {
        return Promise.reject(new Error(`preserved work ${work.id} could not be stored`));
      }
      return Promise.resolve(existing);
    }
    const { patch, ...rest } = work;
    const entry: PreservedWorkEntry = {
      ...rest,
      bytes: patch.byteLength,
      sha256: sha256Hex(patch),
      takenAt: null,
      takenBy: null,
    };
    this.entries.set(work.id, entry);
    this.patches.set(work.id, new Uint8Array(patch));
    return Promise.resolve(entry);
  }

  latestOpen(threadKey: string): Promise<PreservedWorkEntry | null> {
    const open = [...this.entries.values()]
      .filter((entry) => entry.threadKey === threadKey && entry.takenAt === null)
      .filter((entry) => !isSettledConflict(entry))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    return Promise.resolve(open[0] ?? null);
  }

  latestOpenOn(threadKey: string, baseSha: string): Promise<PreservedWorkEntry | null> {
    const open = [...this.entries.values()]
      .filter(
        (entry) =>
          entry.threadKey === threadKey && entry.baseSha === baseSha && entry.takenAt === null,
      )
      .filter((entry) => !isSettledConflict(entry))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    return Promise.resolve(open[0] ?? null);
  }

  entry(id: string): Promise<PreservedWorkEntry | null> {
    return Promise.resolve(this.entries.get(id) ?? null);
  }

  read(id: string): Promise<Uint8Array | null> {
    const entry = this.entries.get(id);
    const patch = this.patches.get(id);
    if (entry === undefined || patch === undefined) return Promise.resolve(null);
    return Promise.resolve(sha256Hex(patch) === entry.sha256 ? new Uint8Array(patch) : null);
  }

  take(id: string, runId: string, at: Date): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry === undefined || entry.takenAt !== null) return Promise.resolve(false);
    this.entries.set(id, { ...entry, takenAt: at, takenBy: runId });
    return Promise.resolve(true);
  }
}
