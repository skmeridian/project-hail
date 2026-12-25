import { EffectNotSentError, LeaseLostError, TransientError } from "../../core/types.js";
import type { EffectProbe, HandlerContext } from "../../core/types.js";
import { isShadowed, onceWhenLive } from "../../forge/writeGuard.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";

import { ownership } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** Names one side effect: at most one per `(threadKey, kind, key)`, optionally bound to a head. */
export interface EffectKey {
  readonly threadKey: string;
  readonly kind: string;
  readonly key: string;
  /** The head the effect is about, so a trusted retry can clear it for that head. */
  readonly head?: string;
}

/**
 * How {@link effect} ended.
 *
 * - `done`: this call performed the write; `value` is what the forge returned.
 * - `already`: it was performed before (recorded, or proved by the probe).
 * - `shadowed`: the repository is in shadow mode. The write was logged as
 *   `effect.would`, nothing was sent and nothing was recorded. There is no
 *   value: a stand-in result or id must never be stored as something real.
 * - `not-owned`: this installation no longer owns the repository. Nothing ran.
 */
export type EffectResult<T> =
  | { readonly status: "done"; readonly value: T }
  | { readonly status: "already" }
  | { readonly status: "shadowed" }
  | { readonly status: "not-owned" };

/**
 * The one path for a handler's forge write.
 *
 * Invariants:
 * - Ownership is asked again immediately before the write and fails closed:
 *   the write is sent only while this installation still holds the lease
 *   under the same fencing epoch the job started with.
 * - The write runs at most once per key across workers, retries and
 *   duplicate jobs, fenced by the job's lease (`onceWhenLive`).
 * - In shadow mode the step is logged and the job goes on normally, but the
 *   effect is not recorded and no stand-in value reaches the caller.
 * - An effect whose earlier outcome is unknown is settled by `probe` (a read
 *   of the forge) and never repeated blind; without a probe it is not repeated.
 *
 * @throws {LeaseLostError} when the job's lease is gone; nothing was sent.
 * @throws {TransientError} when another worker holds the effect, or its
 * outcome is unknown and could not be settled; the job is retried.
 */
export async function effect<T>(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease">,
  target: { readonly host: CodeHost; readonly repo: RepoRef; readonly epoch: number | null },
  key: EffectKey,
  fn: () => Promise<T>,
  probe?: () => Promise<EffectProbe<T>>,
): Promise<EffectResult<T>> {
  // Fenced: the write is sent only under the ownership epoch the job started with.
  const fenced = async (): Promise<boolean> => {
    const grant = await ownership(deps, target.repo);
    return grant.allowed && grant.epoch === target.epoch;
  };
  if (!(await fenced())) return { status: "not-owned" };
  let lost = false;
  const result = await onceWhenLive(
    { host: target.host, repo: target.repo, effects: deps.effects },
    key,
    async () => {
      // Asked again after the key was reserved, immediately before the request leaves.
      if (!(await fenced())) {
        lost = true;
        throw new EffectNotSentError("the repository's ownership changed before the write");
      }
      return fn();
    },
    {
      lease: ctx.lease,
      ...(key.head === undefined ? {} : { head: key.head }),
      ...(probe === undefined ? {} : { probe }),
    },
  ).catch((error: unknown) => {
    if (lost && error instanceof EffectNotSentError) return null;
    throw error;
  });
  if (result === null) return { status: "not-owned" };
  if (result.ran) {
    return isShadowed(result.value)
      ? { status: "shadowed" }
      : { status: "done", value: result.value };
  }
  if ("shadowed" in result) return { status: "shadowed" };
  if (result.leaseLost === true) throw new LeaseLostError();
  if (result.state === "confirmed") return { status: "already" };
  throw new TransientError(`effect ${key.kind} is ${result.state ?? "pending"}; settling later`);
}
