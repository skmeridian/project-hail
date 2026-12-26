import type { ProcessRow } from "./tree.js";

/** The CPU time the children of an agent must use within {@link WORK_WINDOW_MS} to count as working. */
export const WORK_CPU_MS = 2_000;
export const WORK_WINDOW_MS = 60_000;
/** Where the system does not say what the children do, an open tool call counts as work for this long. */
export const OPEN_CALL_MS = 60 * 60_000;

/**
 * Judges from successive looks at the process table whether the children of an
 * agent are doing work, so that a long quiet test is not taken for a hang.
 *
 * Invariants:
 * - Only CPU time counts, and only that of children. The agent itself is left
 *   out: a hung CLI still burns a little, and so does an idle helper, which is
 *   why less than {@link WORK_CPU_MS} in a window is no work.
 * - `known` is false until a look said how much CPU time the children used,
 *   and again after a look that failed. No answer is never "no work".
 */
export class TreeWork {
  private seen = new Map<number, number>();
  private used = 0;
  private window: { readonly at: number; readonly used: number } | null = null;
  /** Whether the last look could tell what the children do. */
  known = false;
  /** When a child was last seen working, in epoch milliseconds, or null. */
  lastAt: number | null = null;

  /** Takes one look: the agent's live children, or null when it failed. True when they worked. */
  observe(children: readonly ProcessRow[] | null, at: number): boolean {
    this.known = children !== null && children.every((row) => row.cpuMs !== undefined);
    if (children === null) return false;
    const now = new Map<number, number>();
    for (const { pid, cpuMs } of children) {
      if (cpuMs === undefined) continue;
      const before = this.seen.get(pid) ?? 0;
      // Less than before is another process that was given the same id.
      this.used += cpuMs < before ? cpuMs : cpuMs - before;
      now.set(pid, cpuMs);
    }
    this.seen = now;
    this.window ??= { at, used: 0 };
    const worked = this.used - this.window.used >= WORK_CPU_MS;
    if (worked) this.lastAt = at;
    if (worked || at - this.window.at >= WORK_WINDOW_MS) this.window = { at, used: this.used };
    return worked;
  }

  /**
   * Since when a run counts as silent. Pure over what was observed.
   *
   * `lastOutputAt` is the agent's last output, `openSince` when its oldest open
   * tool call began (null: none), `limitMs` the silence it is allowed. The
   * result may lie in the future: then an open call still has time left.
   */
  silentSince(lastOutputAt: number, openSince: number | null, limitMs: number): number {
    const since = Math.max(lastOutputAt, this.lastAt ?? lastOutputAt);
    if (this.known || openSince === null) return since;
    return Math.max(since, openSince + OPEN_CALL_MS - limitMs);
  }
}
