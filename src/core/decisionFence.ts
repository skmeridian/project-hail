import { AsyncLocalStorage } from "node:async_hooks";

import { ownershipWriteFence } from "./ownershipFence.js";
import type { WriteFence } from "./ownershipFence.js";
import type { OwnershipFence } from "./types.js";

interface Binding {
  readonly held: OwnershipFence;
  readonly covers: (threadKey: string) => boolean;
}

/**
 * The ownership fence of a running instance, bound to the lease each decision
 * was made under. One object serves every store of the process.
 *
 * A piece of work (a claimed job from its preflight to its last write, or one
 * run of a tick task) runs inside {@link run}. When it reads the lease it is
 * about to decide under, it calls {@link bind}; every fenced write until the
 * work ends is then checked against exactly that lease. The asynchronous
 * context carries the binding, so handlers and stores need not know of it.
 *
 * Invariants:
 * - A write outside a piece of work, before its lease was bound, or for a
 *   thread the lease does not cover is refused.
 * - A lease bound first is never replaced: an instance that lost a
 *   repository and took it back cannot write what it decided before the loss.
 * - Pieces of work never see each other's leases, also when they run at the
 *   same time for one thread.
 */
export class DecisionFence {
  private readonly work = new AsyncLocalStorage<Binding[]>();

  /** Runs one piece of work. It starts with no lease, also inside another piece of work. */
  run<T>(work: () => Promise<T>): Promise<T> {
    return this.work.run([], work);
  }

  /**
   * Notes the lease the current work decides under for the threads `covers`
   * accepts. A sweep over several repositories binds one lease for each.
   * @throws {Error} outside {@link run}, where nothing could use it.
   */
  bind(held: OwnershipFence, covers: (threadKey: string) => boolean): void {
    const bindings = this.work.getStore();
    if (bindings === undefined) throw new Error("an ownership lease was bound outside any work");
    bindings.push({ held, covers });
  }

  /** The {@link WriteFence} to build the stores with. */
  readonly check: WriteFence = ownershipWriteFence(
    (threadKey) => this.work.getStore()?.find((bound) => bound.covers(threadKey))?.held ?? null,
  );
}
