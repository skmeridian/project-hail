import { repoOwnershipId } from "../../core/ownership.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import { agreementName } from "../../core/repoAgreements.js";
import { ThreadRenamedError } from "../../core/threadNames.js";
import type { Logger } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { isHostError, prRefFromThreadKey } from "../../forge/types.js";
import { ComposeError } from "./runtime.js";

/** The immutable ids of the served repositories, as the forge reported them to this process. */
export interface RepoIdentities {
  /**
   * The ownership lease key of a repository, or null when its id is not
   * known or not agreed to, which means it cannot be owned and nothing may be
   * done for it.
   */
  leaseKeyOf(repo: RepoRef): string | null;
  /**
   * The first read, before anything is claimed.
   * @throws {ComposeError} when a served repository is on a forge whose
   * adapter cannot read ids, or when not one repository could be identified.
   * Held names count as identified: the worker runs on to see them confirmed.
   */
  start(): Promise<void>;
  /**
   * Reads every id that is unknown, doubted or due to be read again. A
   * failure is logged. Never throws.
   */
  resolve(): Promise<void>;
  /** Something did not agree with the id of this repository: the next {@link resolve} reads it again. */
  doubt(repo: RepoRef): void;
  /** The lease keys known so far. */
  leaseKeys(): string[];
  /** How many served names are held because another repository has them now. */
  held(): number;
}

/** How long an id is used before the forge is asked again. */
const REREAD_AFTER_MS = 10 * 60_000;

/** How many reads in a row may fail before an id that nothing contradicts is no longer used. */
const MAX_FAILED_READS = 3;

/** An id as last read, and what has happened since. */
interface KnownId {
  readonly id: string;
  readonly readAt: number;
  readonly failedReads: number;
  readonly doubted: boolean;
}

const nameOf = agreementName;

/**
 * Builds the identity table for the repositories an instance serves.
 *
 * A lease is keyed by the forge's immutable repository id, but handlers
 * address a repository through its thread key, which carries only the slug.
 * This table is what connects the two.
 *
 * Invariants:
 * - An id comes from the forge, never from the slug. No id, no lease.
 * - A reference that carries an id of its own must agree with the table. When
 *   it does not (the slug was given to another repository), there is no key.
 * - An id is not taken on trust for the life of the process: a name can be
 *   given to another repository while it runs. It is read again after
 *   {@link REREAD_AFTER_MS}, and at the next {@link RepoIdentities.resolve}
 *   once something contradicts it (a reference with another id, a write the
 *   fence refused, see {@link doubtingFence}).
 * - An id is used only when `agree` accepts it (`src/core/repoAgreements.ts`).
 *   A name that now belongs to another repository than the agreed one is held:
 *   it has no key until an operator confirms it, and it is read again at every
 *   resolve. An agreement that cannot be read is a failed read of the id.
 * - A doubted id that cannot be read again is forgotten, so nothing is done
 *   for the repository until a read succeeds. One that nothing contradicts
 *   survives fewer than {@link MAX_FAILED_READS} failed reads in a row: a
 *   short outage must not throw away an agent run that is under way.
 *
 * The lease of an id that was replaced is not renewed any more and expires.
 */
export function repoIdentities(
  forges: ForgeRegistry,
  served: readonly RepoRef[],
  log: Logger,
  now: () => Date,
  agree: (name: string, leaseKey: string) => Promise<boolean>,
): RepoIdentities {
  const ids = new Map<string, KnownId>();
  /** The names that are held, with the lease key of the repository that has each of them now. */
  const held = new Map<string, string>();
  const keyFor = (repo: RepoRef, id: string): string | null =>
    repoOwnershipId(forges.get(repo.forgeId).instance, { id });
  const leaseKeys = (): string[] =>
    served.flatMap((repo) => {
      const id = ids.get(nameOf(repo))?.id;
      const key = id === undefined ? null : keyFor(repo, id);
      return key === null ? [] : [key];
    });
  const isDue = (known: KnownId): boolean =>
    known.doubted || known.failedReads > 0 || now().getTime() - known.readAt >= REREAD_AFTER_MS;
  const doubt = (repo: RepoRef): void => {
    const known = ids.get(nameOf(repo));
    if (known !== undefined) ids.set(nameOf(repo), { ...known, doubted: true });
  };
  /** Notes a failed read of an id that was known, and forgets the id when it may no longer be used. */
  const readFailed = (repo: RepoRef): void => {
    const known = ids.get(nameOf(repo));
    if (known === undefined) return;
    const failedReads = known.failedReads + 1;
    if (known.doubted || failedReads >= MAX_FAILED_READS) ids.delete(nameOf(repo));
    else ids.set(nameOf(repo), { ...known, failedReads });
  };
  const resolve = async (): Promise<void> => {
    for (const repo of served) {
      const known = ids.get(nameOf(repo));
      if (known !== undefined && !isDue(known)) continue;
      let error = "no-stable-id";
      try {
        const id = await forges.get(repo.forgeId).repo.stableId?.(repo);
        const key = id === undefined ? null : keyFor(repo, id);
        if (id !== undefined && key !== null) {
          const name = nameOf(repo);
          const fields = { repo: repo.slug, forge: repo.forgeId };
          // Contradicted: if the agreement cannot be read now, the former id must not live on.
          if (known !== undefined && known.id !== id) doubt(repo);
          if (!(await agree(name, key))) {
            ids.delete(name);
            // Once for each new repository, not at every pass.
            if (held.get(name) !== key) {
              log.event("ownership.identity-held", { ...fields, repoId: key });
            }
            held.set(name, key);
            continue;
          }
          ids.set(name, {
            id,
            readAt: now().getTime(),
            failedReads: 0,
            doubted: false,
          });
          if (held.delete(name)) log.event("ownership.identity-agreed", { ...fields, repoId: key });
          continue;
        }
      } catch (cause) {
        // The kind only: a message could carry text from the forge.
        error = isHostError(cause) ? cause.kind : "error";
      }
      readFailed(repo);
      log.event("ownership.identity-unknown", { repo: repo.slug, forge: repo.forgeId, error });
    }
  };
  return {
    leaseKeyOf(repo) {
      const id = ids.get(nameOf(repo))?.id;
      if (id === undefined) return null;
      if (repo.id !== undefined && repo.id !== id) {
        doubt(repo);
        return null;
      }
      return keyFor(repo, id);
    },
    async start() {
      const unable = new Set(
        served
          .map((repo) => repo.forgeId)
          .filter((forgeId) => forges.get(forgeId).repo.stableId === undefined),
      );
      if (unable.size > 0) {
        throw new ComposeError(
          `forges.${[...unable].join(", forges.")}: the adapter cannot read a repository's ` +
            "immutable id, so its repositories cannot be owned by this instance. A repository " +
            "name is no substitute: it can change and be given to another repository",
        );
      }
      await resolve();
      if (leaseKeys().length === 0 && held.size === 0) {
        throw new ComposeError(
          "no served repository could be identified: the code host did not answer with its id " +
            "(check the credential and the repository names)",
        );
      }
    },
    resolve,
    doubt,
    leaseKeys,
    held: () => held.size,
  };
}

/**
 * The write fence of the worker, which also notes when it refuses a write
 * because the thread belongs to another repository than the leased one: the
 * id behind the lease may be out of date. The write stays refused.
 */
export function doubtingFence(
  fence: WriteFence,
  identities: () => Pick<RepoIdentities, "doubt">,
  defaultForgeId: string,
): WriteFence {
  return async (tx, threadKey, takingFor) => {
    try {
      await fence(tx, threadKey, takingFor);
    } catch (error) {
      if (error instanceof ThreadRenamedError) {
        const pr = prRefFromThreadKey(threadKey, defaultForgeId);
        if (pr !== null) identities().doubt(pr.repo);
      }
      throw error;
    }
  };
}
