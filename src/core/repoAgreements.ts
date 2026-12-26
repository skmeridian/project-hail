/**
 * Which repository a configured name stands for, as an operator agreed.
 *
 * A name can be given to another repository. That one never agreed to
 * anything, so it is not served until an operator confirms it.
 *
 * Invariants:
 * - Only the first read of a name is agreed to without asking. After that,
 *   only {@link confirmRepoId} changes what is agreed.
 * - A stored value that cannot be understood agrees to nothing.
 * - Every change has an audit row; reading the same id again writes nothing.
 */
import type { Db } from "./db.js";
import { lockRuntimeKey, REPO_AGREEMENT_PREFIX, writeRuntimeKey } from "./runtimeConfig.js";
import { repoIdOfLease } from "./ownership.js";
import type { JsonValue } from "./types.js";

/** Runtime-configuration keys: this, then `<forge>:<name in lower case>`. */
const PREFIX = REPO_AGREEMENT_PREFIX;

/** What is stored for one configured name. Both ids are lease keys: the code host's address and the id. */
export interface RepoAgreement {
  /** `<forge>:<name>`, as commands take and print it. */
  readonly name: string;
  /** The repository the name is served as; empty when the stored value makes no sense. */
  readonly agreed: string;
  /** The other repository that has the name now; null when nothing is held. */
  readonly seen: string | null;
}

/** How a configured name is written in commands and in the store. */
export function agreementName(repo: { readonly forgeId: string; readonly slug: string }): string {
  return `${repo.forgeId}:${repo.slug.toLowerCase()}`;
}

function parse(name: string, value: JsonValue): RepoAgreement {
  const fields = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  const { agreed, seen } = fields as { readonly agreed?: JsonValue; readonly seen?: JsonValue };
  return {
    name,
    agreed: typeof agreed === "string" ? agreed : "",
    seen: typeof seen === "string" ? seen : null,
  };
}

/**
 * Whether `name` may be served as the repository it resolved to. The first
 * repository of a name is stored; another one is noted as seen and refused.
 */
export async function agreeToRepoId(
  db: Db,
  name: string,
  leaseKey: string,
  actor: string,
): Promise<boolean> {
  const key = PREFIX + name;
  return db.transaction(async (tx) => {
    const old = await lockRuntimeKey(tx, key);
    if (old === null) {
      await writeRuntimeKey(tx, key, old, { agreed: leaseKey }, actor);
      return true;
    }
    const { agreed, seen } = parse(name, old);
    if (agreed === leaseKey) {
      // The name is back with the agreed repository: nothing is held any more.
      if (seen !== null) await writeRuntimeKey(tx, key, old, { agreed }, actor);
      return true;
    }
    if (seen !== leaseKey) {
      await writeRuntimeKey(tx, key, old, { agreed, seen: leaseKey }, actor);
    }
    return false;
  });
}

/** Every name with a stored repository, by name. */
export async function listRepoAgreements(db: Pick<Db, "query">): Promise<RepoAgreement[]> {
  const { rows } = await db.query<{ key: string; value: JsonValue }>(
    `SELECT key, value FROM runtime_config WHERE starts_with(key, $1) ORDER BY key`,
    [PREFIX],
  );
  return rows.map(({ key, value }) => parse(key.slice(PREFIX.length), value));
}

/** The code host's id of the repository a name is held for; null when nothing is held at the name. */
export async function heldRepoId(db: Db, name: string): Promise<string | null> {
  const { rows } = await db.query<{ value: JsonValue }>(
    `SELECT value FROM runtime_config WHERE key = $1`,
    [PREFIX + name],
  );
  const seen = rows[0] === undefined ? null : parse(name, rows[0].value).seen;
  return seen === null ? null : repoIdOfLease(seen);
}

/**
 * Agrees that `name` now stands for the repository with this id.
 *
 * `not-held` when no other repository was seen under the name, `other-id`
 * when the one last seen has another id: an operator agrees to the
 * repository they looked at, not to whichever has the name by now.
 */
export async function confirmRepoId(
  db: Db,
  name: string,
  id: string,
  actor: string,
): Promise<"confirmed" | "not-held" | "other-id"> {
  const key = PREFIX + name;
  return db.transaction(async (tx) => {
    const old = await lockRuntimeKey(tx, key);
    const seen = old === null ? null : parse(name, old).seen;
    if (seen === null) return "not-held";
    if (repoIdOfLease(seen) !== id) return "other-id";
    await writeRuntimeKey(tx, key, old, { agreed: seen }, actor);
    return "confirmed";
  });
}
