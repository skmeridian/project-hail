import type {
  BuildItem,
  BuildItemInsert,
  BuildItemInsertResult,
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

  insert(row: BuildItemInsert): Promise<BuildItemInsertResult> {
    return asPromise(() => {
      const write = normaliseInsert(row);
      const id = MemoryBuildItemStore.id(row);
      const current = this.rows.get(id);
      if (current !== undefined) {
        return { outcome: "issue-exists" };
      }
      const part =
        write.parentIssue === null
          ? undefined
          : [...this.rows.values()].find(
              (existing) =>
                existing.forge === row.forge &&
                existing.repoId === row.repoId &&
                existing.parentIssue === write.parentIssue &&
                existing.part === write.part,
            );
      if (write.parentIssue !== null && write.part !== null && part !== undefined) {
        return { outcome: "part-exists", issue: part.issue };
      }
      if (
        write.state === "building" &&
        [...this.rows.values()].some(
          (existing) =>
            existing.forge === row.forge &&
            existing.repoId === row.repoId &&
            (existing.state === "planning" || existing.state === "building"),
        )
      ) {
        throw new TypeError("build item: the repository already has a build slot");
      }
      const at = this.now();
      this.rows.set(
        id,
        clone({
          forge: row.forge,
          repoId: row.repoId,
          repo: row.repo,
          issue: row.issue,
          place: null,
          ...write,
          revision: 0,
          createdAt: at,
          updatedAt: at,
        }),
      );
      return { outcome: "inserted" };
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
      if (
        (to === "planning" || to === "building") &&
        [...this.rows.values()].some(
          (existing) =>
            existing.forge === key.forge &&
            existing.repoId === key.repoId &&
            existing.issue !== key.issue &&
            (existing.state === "planning" || existing.state === "building"),
        )
      )
        return false;
      if (
        write.parentIssue !== null &&
        [...this.rows.values()].some(
          (existing) =>
            existing.forge === key.forge &&
            existing.repoId === key.repoId &&
            existing.issue !== key.issue &&
            existing.parentIssue === write.parentIssue &&
            existing.part === write.part,
        )
      ) {
        return false;
      }
      this.rows.set(
        id,
        clone({
          ...current,
          repo: key.repo,
          ...write,
          revision: current.revision + 1,
          updatedAt: this.now(),
        }),
      );
      return true;
    });
  }

  parts(repo: BuildRepo, parent: number): Promise<readonly BuildItem[]> {
    return asPromise(() => {
      assertBuildKey({ ...repo, issue: parent });
      return [...this.rows.values()]
        .filter(
          (row) =>
            row.forge === repo.forge && row.repoId === repo.repoId && row.parentIssue === parent,
        )
        .sort((left, right) => (left.part ?? 0) - (right.part ?? 0) || left.issue - right.issue)
        .map(clone);
    });
  }

  begun(forge: string): Promise<readonly BuildItem[]> {
    return asPromise(() =>
      [...this.rows.values()]
        .filter(
          (row) =>
            row.forge === forge &&
            (row.state === "opening" ||
              row.state === "open" ||
              ((row.state === "stopped" || row.state === "done") &&
                row.branch !== null &&
                row.nextTryAt !== null)),
        )
        .sort((left, right) => left.issue - right.issue)
        .map(clone),
    );
  }

  byPullNumber(forge: string, number: number): Promise<readonly BuildItem[]> {
    return asPromise(() => {
      if (forge.length === 0 || !Number.isSafeInteger(number) || number < 1)
        throw new TypeError("build item: invalid pull request lookup");
      return [...this.rows.values()]
        .filter((row) => row.forge === forge && row.pullNumber === number)
        .sort((left, right) => left.repoId.localeCompare(right.repoId) || left.issue - right.issue)
        .map(clone);
    });
  }

  list(repo: BuildRepo): Promise<readonly BuildItem[]> {
    return asPromise(() => {
      assertBuildRepo(repo.forge, repo.repoId, repo.repo);
      return [...this.rows.values()]
        .filter((row) => row.forge === repo.forge && row.repoId === repo.repoId)
        .sort((left, right) => left.issue - right.issue)
        .map(clone);
    });
  }

  savePlaces(repo: BuildRepo, places: ReadonlyMap<number, number>): Promise<void> {
    return asPromise(() => {
      assertBuildRepo(repo.forge, repo.repoId, repo.repo);
      for (const [issue, place] of places) {
        if (!Number.isSafeInteger(issue) || issue < 1 || !Number.isSafeInteger(place) || place < 1)
          throw new TypeError("build item: invalid place");
      }
      for (const [key, row] of this.rows) {
        if (row.forge !== repo.forge || row.repoId !== repo.repoId) continue;
        const place = places.get(row.issue) ?? null;
        if (row.place !== place) this.rows.set(key, clone({ ...row, place }));
      }
    });
  }

  private static id(key: BuildItemKey): string {
    return `${key.forge}\0${key.repoId}\0${String(key.issue)}`;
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
