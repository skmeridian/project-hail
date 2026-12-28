import type {
  BuildItem,
  BuildItemInsert,
  BuildItemKey,
  BuildItemPatch,
  BuildItemState,
  BuildItemStore,
  BuildRepo,
} from "../../src/core/buildItems.js";
import {
  assertBuildKey,
  assertBuildPatch,
  assertBuildRepo,
  assertBuildState,
  assertOpeningPatch,
  assertRevision,
  normaliseInsert,
  normaliseTransition,
} from "../../src/core/buildItems.js";

/**
 * In-memory {@link BuildItemStore}. The check and the write run in the promise
 * executor, before the call returns, so two overlapping calls still have one
 * winner. A bad row rejects. It does not prove a database lock; the Postgres
 * test does. The revision is part of the compare-and-set, as in Postgres.
 */
export class MemoryBuildItemStore implements BuildItemStore {
  private readonly rows = new Map<string, BuildItem>();
  private readonly now: () => Date;

  constructor(options: { readonly now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  get(key: BuildItemKey): Promise<BuildItem | null> {
    return asPromise(() => {
      assertBuildKey(key);
      const row = this.rows.get(MemoryBuildItemStore.id(key));
      return row === undefined ? null : clone(row);
    });
  }

  insert(row: BuildItemInsert): Promise<boolean> {
    return asPromise(() => {
      const write = normaliseInsert(row);
      const id = MemoryBuildItemStore.id(row);
      if (this.rows.has(id)) return false;
      const at = this.now();
      this.rows.set(
        id,
        clone({
          forge: row.forge,
          repo: row.repo,
          issue: row.issue,
          ...write,
          revision: 0,
          createdAt: at,
          updatedAt: at,
        }),
      );
      return true;
    });
  }

  compareAndSet(
    key: BuildItemKey,
    from: BuildItemState,
    revision: number,
    to: BuildItemState,
    patch: BuildItemPatch = {},
  ): Promise<boolean> {
    return asPromise(() => {
      assertBuildKey(key);
      assertBuildState(from);
      assertRevision(revision);
      assertBuildState(to);
      assertBuildPatch(patch);
      assertOpeningPatch(to, patch);
      const id = MemoryBuildItemStore.id(key);
      const current = this.rows.get(id);
      if (current === undefined || current.state !== from || current.revision !== revision) {
        return false;
      }
      const write = normaliseTransition(current, to, patch);
      this.rows.set(
        id,
        clone({ ...current, ...write, revision: current.revision + 1, updatedAt: this.now() }),
      );
      return true;
    });
  }

  parts(repo: BuildRepo, parent: number): Promise<readonly BuildItem[]> {
    return asPromise(() => {
      assertBuildKey({ ...repo, issue: parent });
      return [...this.rows.values()]
        .filter(
          (row) => row.forge === repo.forge && row.repo === repo.repo && row.parentIssue === parent,
        )
        .sort((left, right) => (left.part ?? 0) - (right.part ?? 0) || left.issue - right.issue)
        .map(clone);
    });
  }

  inFlight(repo: BuildRepo): Promise<readonly BuildItem[]> {
    return asPromise(() => {
      assertBuildRepo(repo.forge, repo.repo);
      return [...this.rows.values()]
        .filter(
          (row) =>
            row.forge === repo.forge &&
            row.repo === repo.repo &&
            (row.state === "opening" || row.state === "open"),
        )
        .sort((left, right) => left.issue - right.issue)
        .map(clone);
    });
  }

  private static id(key: BuildItemKey): string {
    return `${key.forge}\0${key.repo}\0${String(key.issue)}`;
  }
}

function clone(row: BuildItem): BuildItem {
  return structuredClone(row);
}

/** Runs `body` at once and turns a throw into a rejection. */
function asPromise<T>(body: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      resolve(body());
    } catch (error) {
      reject(error instanceof Error ? error : new Error("build item store failed"));
    }
  });
}
