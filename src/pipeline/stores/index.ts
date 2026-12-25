/**
 * The handlers' durable state on Postgres: opt-ins, limit grants, command
 * consent, the verdict log, step budgets and agent runs. Composition code builds all of
 * them with {@link createStateStores}.
 */
import { PgAgentRunStore } from "../../core/agentRunsPg.js";
import type { Db } from "../../core/db.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import { PgVerdictLog } from "../../core/verdictsPg.js";
import type { ForgeRegistry } from "../../forge/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import { assertLiveNow, writeModeOf } from "../../forge/writeGuard.js";

import { PgCommandConsentStore } from "./commandConsent.js";
import { PgLimitGrantStore } from "./limitGrants.js";
import { PgOptInStore } from "./optIns.js";
import { PgStepLedger } from "./stepLedger.js";

export { PgCommandConsentStore } from "./commandConsent.js";
export { PgLimitGrantStore } from "./limitGrants.js";
export type { GrantUseRecord, LimitGrantLog, StoredLimitGrant } from "./limitGrants.js";
export { PgOptInStore } from "./optIns.js";
export { PgStepLedger } from "./stepLedger.js";

/**
 * Whether a thread's state belongs to shadow mode, by the write guard's own
 * answer for its repository. Only a clear `live` is live: a repository that
 * is off, a forge that is not configured, a host that is not guarded and a
 * key that does not parse are all recorded apart from live state.
 */
export function shadowStateOf(forges: ForgeRegistry): (threadKey: string) => boolean {
  return (threadKey) => {
    const pr = prRefFromThreadKey(threadKey, forges.defaultForgeId);
    if (pr === null) return true;
    try {
      return writeModeOf(forges.get(pr.repo.forgeId), pr.repo) !== "live";
    } catch {
      return true;
    }
  };
}

/**
 * Rejects unless a live row may be written for the thread now: its host's own
 * mode and the mode recorded by the newest process of this instance must both
 * be `live`, so the stricter one wins.
 */
export function liveStateGuard(forges: ForgeRegistry): (threadKey: string) => Promise<void> {
  return async (threadKey) => {
    const pr = prRefFromThreadKey(threadKey, forges.defaultForgeId);
    if (pr === null) throw new Error("live state needs a readable thread key");
    await assertLiveNow(forges.get(pr.repo.forgeId), pr.repo, "state.write");
  };
}

/** The Postgres state stores, named as the handler bundle names them. */
export interface StateStores {
  readonly optIns: PgOptInStore;
  readonly limitGrants: PgLimitGrantStore;
  readonly commandConsent: PgCommandConsentStore;
  /** `agentStep.verdicts`. */
  readonly verdicts: PgVerdictLog;
  /** `agentStep.steps`. */
  readonly steps: PgStepLedger;
  /** `agentStep.runs`, and the agent executor's `runs`. */
  readonly runs: PgAgentRunStore;
}

/** Builds every state store over one database. `forges` must be the guarded hosts the handlers get. */
export function createStateStores(db: Db, forges: ForgeRegistry, fence: WriteFence): StateStores {
  const options: StateStoreOptions = {
    isShadow: shadowStateOf(forges),
    assertLive: liveStateGuard(forges),
    fence,
  };
  return {
    optIns: new PgOptInStore(db, options),
    limitGrants: new PgLimitGrantStore(db, options),
    commandConsent: new PgCommandConsentStore(db, options),
    verdicts: new PgVerdictLog(db, options),
    steps: new PgStepLedger(db, options),
    runs: new PgAgentRunStore(db, options),
  };
}
