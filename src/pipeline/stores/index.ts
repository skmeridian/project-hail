/**
 * The handlers' durable state on Postgres: opt-ins, limit grants, command
 * consent, the verdict log, step budgets, agent runs and shadow commits. Composition code builds all of
 * them with {@link createStateStores}.
 */
import { PgAgentRunStore } from "../../core/agentRunsPg.js";
import type { Db } from "../../core/db.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import { PgShadowCommitStore } from "../../core/shadowCommits.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import { PgVerdictLog } from "../../core/verdictsPg.js";
import type { ForgeRegistry } from "../../forge/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import { WriteModeChangedError, writeModeNow } from "../../forge/writeGuard.js";

import { PgCommandConsentStore } from "./commandConsent.js";
import { PgConflictTries } from "./conflictTries.js";
import { PgLimitGrantStore } from "./limitGrants.js";
import { PgOptInStore } from "./optIns.js";
import { PgStepLedger } from "./stepLedger.js";

export { PgCommandConsentStore } from "./commandConsent.js";
export { PgConflictTries } from "./conflictTries.js";
export { PgLimitGrantStore } from "./limitGrants.js";
export type { GrantUseRecord, LimitGrantLog, StoredLimitGrant } from "./limitGrants.js";
export { PgOptInStore } from "./optIns.js";
export { PgStepLedger } from "./stepLedger.js";

/**
 * Whether a thread's state belongs to shadow mode, by the write guard's own
 * answer for its repository and the mode the newest process recorded; the
 * stricter one wins. Only a clear `live` is live: a repository that is off, a
 * forge that is not configured, a host that is not guarded and a key that
 * does not parse are all recorded apart from live state.
 *
 * @throws {WriteModeChangedError} transient, when the recorded mode cannot be
 * read: a live job must not go on as if nothing had been stored for it.
 */
export function shadowStateOf(forges: ForgeRegistry): (threadKey: string) => Promise<boolean> {
  return async (threadKey) => {
    const pr = prRefFromThreadKey(threadKey, forges.defaultForgeId);
    if (pr === null) return true;
    try {
      return (await writeModeNow(forges.get(pr.repo.forgeId), pr.repo)) !== "live";
    } catch (error) {
      if (error instanceof WriteModeChangedError) throw error;
      return true;
    }
  };
}

/** The Postgres state stores, named as the handler bundle names them. */
export interface StateStores {
  readonly optIns: PgOptInStore;
  readonly limitGrants: PgLimitGrantStore;
  readonly commandConsent: PgCommandConsentStore;
  /** Read by the loop governor, written by the handler of `run.resolve-conflict`. */
  readonly conflicts: PgConflictTries;
  /** `agentStep.verdicts`. */
  readonly verdicts: PgVerdictLog;
  /** `agentStep.steps`. */
  readonly steps: PgStepLedger;
  /** `agentStep.runs`, and the agent executor's `runs`. */
  readonly runs: PgAgentRunStore;
  /** Where the fix checkout keeps the commit of a shadow run. */
  readonly shadowCommits: PgShadowCommitStore;
}

/** Builds every state store over one database. `forges` must be the guarded hosts the handlers get. */
export function createStateStores(db: Db, forges: ForgeRegistry, fence: WriteFence): StateStores {
  const options: StateStoreOptions = {
    isShadow: shadowStateOf(forges),
    fence,
  };
  return {
    optIns: new PgOptInStore(db, options),
    limitGrants: new PgLimitGrantStore(db, options),
    commandConsent: new PgCommandConsentStore(db, options),
    conflicts: new PgConflictTries(db, options),
    verdicts: new PgVerdictLog(db, options),
    steps: new PgStepLedger(db, options),
    runs: new PgAgentRunStore(db, options),
    shadowCommits: new PgShadowCommitStore(db, options),
  };
}
