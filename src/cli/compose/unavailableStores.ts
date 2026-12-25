import type { CommandConsentStore } from "../../pipeline/consent/index.js";
import type { LimitGrantStore, OptInStore } from "../../pipeline/handlers/deps.js";

/** Thrown by a store that has no durable implementation in this build. Names the store, nothing else. */
export class StoreUnavailableError extends Error {
  constructor(store: string) {
    super(`the ${store} store has no durable implementation in this build`);
    this.name = "StoreUnavailableError";
  }
}

/**
 * Stand-ins for the stores that have no Postgres implementation yet: opt-in
 * times, limit grants and command consent.
 *
 * Invariant: they keep nothing, so nothing can be lost at exit, and every
 * answer is the closed one. A read reports "unreadable" (the opt-in read
 * throws, the command-consent entry is stale), which every caller must treat
 * as consent absent; a write throws. No state lives outside Postgres, and a
 * feature that needs one of these stores does not half-work from memory.
 */
export function unavailableStores(): {
  readonly optIns: OptInStore;
  readonly limitGrants: LimitGrantStore;
  readonly commandConsent: CommandConsentStore;
} {
  const refuse = (store: string) => (): Promise<never> =>
    Promise.reject(new StoreUnavailableError(store));
  return {
    optIns: { get: refuse("opt-in"), open: refuse("opt-in"), close: refuse("opt-in") },
    limitGrants: { grant: refuse("limit-grant") },
    commandConsent: {
      // Stale means "being refreshed": the reader takes it as unreadable, so consent stays closed.
      get: () => Promise.resolve({ record: null, stale: true }),
      markStale: () => Promise.resolve(),
      set: refuse("command-consent"),
    },
  };
}
