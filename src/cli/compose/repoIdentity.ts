import { repoOwnershipId } from "../../core/ownership.js";
import type { Logger } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { isHostError } from "../../forge/types.js";
import { ComposeError } from "./runtime.js";

/** The immutable ids of the served repositories, as the forge reported them to this process. */
export interface RepoIdentities {
  /**
   * The ownership lease key of a repository, or null when its id is not
   * known, which means it cannot be owned and nothing may be done for it.
   */
  leaseKeyOf(repo: RepoRef): string | null;
  /**
   * The first read, before anything is claimed.
   * @throws {ComposeError} when a served repository is on a forge whose
   * adapter cannot read ids, or when not one repository could be identified.
   */
  start(): Promise<void>;
  /** Reads every id not known yet. A failure is logged and leaves that one unknown. Never throws. */
  resolve(): Promise<void>;
  /** The lease keys known so far. */
  leaseKeys(): string[];
}

const nameOf = (repo: RepoRef): string => `${repo.forgeId}:${repo.slug.toLowerCase()}`;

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
 * - An id, once read, stands for the life of the process.
 */
export function repoIdentities(
  forges: ForgeRegistry,
  served: readonly RepoRef[],
  log: Logger,
): RepoIdentities {
  const ids = new Map<string, string>();
  const keyFor = (repo: RepoRef, id: string): string | null =>
    repoOwnershipId(forges.get(repo.forgeId).instance, { id });
  const leaseKeys = (): string[] =>
    served.flatMap((repo) => {
      const id = ids.get(nameOf(repo));
      const key = id === undefined ? null : keyFor(repo, id);
      return key === null ? [] : [key];
    });
  const resolve = async (): Promise<void> => {
    for (const repo of served) {
      if (ids.has(nameOf(repo))) continue;
      let error = "no-stable-id";
      try {
        const id = await forges.get(repo.forgeId).repo.stableId?.(repo);
        if (id !== undefined && id.trim() !== "") {
          ids.set(nameOf(repo), id);
          continue;
        }
      } catch (cause) {
        // The kind only: a message could carry text from the forge.
        error = isHostError(cause) ? cause.kind : "error";
      }
      log.event("ownership.identity-unknown", { repo: repo.slug, forge: repo.forgeId, error });
    }
  };
  return {
    leaseKeyOf(repo) {
      const id = ids.get(nameOf(repo));
      if (id === undefined || (repo.id !== undefined && repo.id !== id)) return null;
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
      if (leaseKeys().length === 0) {
        throw new ComposeError(
          "no served repository could be identified: the code host did not answer with its id " +
            "(check the credential and the repository names)",
        );
      }
    },
    resolve,
    leaseKeys,
  };
}
