import { forgeOf } from "../../src/core/threads.js";
import type { ThreadStoreExt } from "../../src/core/threads.js";
import type { Clock, PhaseGuard, Thread, ThreadFilter, ThreadPhase } from "../../src/core/types.js";

/** Per-thread state in memory, with the same compare-and-set rules as the Postgres store. */
export class MemoryThreadStore implements ThreadStoreExt {
  private readonly threads = new Map<string, Thread>();
  private tick = 0;

  constructor(private readonly clock: Pick<Clock, "now">) {}

  get(threadKey: string): Promise<Thread | null> {
    return Promise.resolve(this.threads.get(threadKey) ?? null);
  }

  /** Called with the old and the new key when a thread is re-keyed, so other fakes can follow. */
  onRekey: (from: string, to: string) => void = () => undefined;

  ensure(threadKey: string, repo: string, pr: number, repoId?: string): Promise<Thread> {
    const existing = this.threads.get(threadKey);
    const forge = forgeOf(threadKey);
    const sameIdentity = (thread: Thread): boolean =>
      repoId !== undefined &&
      thread.repoId === repoId &&
      thread.pr === pr &&
      forgeOf(thread.threadKey) === forge;
    if (existing?.repoId != null && repoId !== undefined && existing.repoId !== repoId) {
      // Another repository has the name now: its old thread waits under its id.
      const aside = `id:${existing.repoId}#${String(pr)}${forge === "" ? "" : `@${forge}`}`;
      this.threads.delete(threadKey);
      this.write({ ...existing, threadKey: aside, repo: `id:${existing.repoId}` });
      this.onRekey(threadKey, aside);
    } else if (existing !== undefined) {
      const taken = [...this.threads.values()].some(sameIdentity);
      if (repoId === undefined || existing.repoId != null || existing.pr !== pr || taken) {
        return Promise.resolve(existing);
      }
      const learned = { ...existing, repoId };
      this.threads.set(threadKey, learned);
      return Promise.resolve(learned);
    }
    const renamed = [...this.threads.values()].find(sameIdentity);
    if (renamed !== undefined) {
      this.threads.delete(renamed.threadKey);
      this.write({ ...renamed, threadKey, repo });
      this.onRekey(renamed.threadKey, threadKey);
      return Promise.resolve(this.threads.get(threadKey) ?? renamed);
    }
    const created: Thread = {
      threadKey,
      repo,
      pr,
      cycle: 0,
      phase: "idle",
      headSha: null,
      repoId: repoId ?? null,
      updatedAt: this.stamp(),
    };
    this.threads.set(threadKey, created);
    return Promise.resolve(created);
  }

  beginCycle(threadKey: string, expectedCycle: number): Promise<number | null> {
    const thread = this.threads.get(threadKey);
    if (thread === undefined || thread.cycle !== expectedCycle) return Promise.resolve(null);
    this.write({ ...thread, cycle: thread.cycle + 1 });
    return Promise.resolve(thread.cycle + 1);
  }

  handBackCycle(threadKey: string, cycle: number): Promise<boolean> {
    const thread = this.threads.get(threadKey);
    if (thread === undefined || cycle <= 0 || thread.cycle !== cycle) return Promise.resolve(false);
    this.write({ ...thread, cycle: cycle - 1 });
    return Promise.resolve(true);
  }

  setPhase(threadKey: string, phase: ThreadPhase, guard: PhaseGuard = {}): Promise<boolean> {
    const thread = this.threads.get(threadKey);
    if (thread === undefined) return Promise.resolve(false);
    if (guard.cycle !== undefined && guard.cycle !== thread.cycle) return Promise.resolve(false);
    if (guard.headSha !== undefined && guard.headSha !== thread.headSha) {
      return Promise.resolve(false);
    }
    this.write({ ...thread, phase });
    return Promise.resolve(true);
  }

  /** Threads recorded as closed. */
  readonly closed = new Set<string>();

  setClosed(threadKey: string, closed: boolean): Promise<void> {
    if (closed && this.threads.has(threadKey)) this.closed.add(threadKey);
    if (!closed) this.closed.delete(threadKey);
    return Promise.resolve();
  }

  setHead(threadKey: string, headSha: string, expectedPrevious: string | null): Promise<boolean> {
    const thread = this.threads.get(threadKey);
    if (thread === undefined || thread.headSha !== expectedPrevious) return Promise.resolve(false);
    this.write({ ...thread, headSha });
    return Promise.resolve(true);
  }

  list(filter: ThreadFilter = {}): Promise<Thread[]> {
    const limit = Math.min(1_000, Math.max(1, Math.floor(filter.limit ?? 100)));
    const threads = [...this.threads.values()]
      .filter(
        (thread) =>
          (filter.repo === undefined || thread.repo === filter.repo) &&
          (filter.headSha === undefined || thread.headSha === filter.headSha) &&
          (filter.phases === undefined || filter.phases.includes(thread.phase)),
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, limit);
    return Promise.resolve(threads);
  }

  /** A strictly increasing time, so "most recently updated first" is deterministic under a frozen clock. */
  private stamp(): Date {
    this.tick += 1;
    return new Date(this.clock.now().getTime() + this.tick);
  }

  private write(thread: Thread): void {
    this.threads.set(thread.threadKey, { ...thread, updatedAt: this.stamp() });
  }
}
