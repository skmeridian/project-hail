import { FakeClock } from "../fakes/clock.js";
import type { Lease } from "../../src/core/types.js";
import { MemoryEffectLedger } from "../fakes/memoryEffectLedger.js";
import { MemoryHoldStore } from "../fakes/memoryHoldStore.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { MemoryRetryBudget } from "../fakes/memoryRetryBudget.js";
import { MemoryRuntimeConfigStore } from "../fakes/memoryRuntimeConfigStore.js";
import { MemoryThreadStore } from "../fakes/memoryThreadStore.js";
import { MemoryWaitStore } from "../fakes/memoryWaitStore.js";
import { effectLedgerSuite } from "./suites/effectLedger.suite.js";
import { holdStoreSuite } from "./suites/holdStore.suite.js";
import {
  retryBudgetSuite,
  runtimeConfigSuite,
  threadStoreSuite,
} from "./suites/stateStores.suite.js";
import { waitStoreSuite } from "./suites/waitStore.suite.js";

const STALE_SECONDS = 900;
const WAIT_EXPIRY_SECONDS = 3_600;

threadStoreSuite("MemoryThreadStore", () =>
  Promise.resolve(new MemoryThreadStore(new FakeClock())),
);

runtimeConfigSuite("MemoryRuntimeConfigStore", () =>
  Promise.resolve(new MemoryRuntimeConfigStore(new FakeClock())),
);

holdStoreSuite("MemoryHoldStore", () => Promise.resolve(new MemoryHoldStore()));

retryBudgetSuite("MemoryRetryBudget", () => Promise.resolve(new MemoryRetryBudget()));

effectLedgerSuite(
  "MemoryEffectLedger",
  () => {
    const clock = new FakeClock();
    const jobs = new MemoryJobStore(clock);
    // A heartbeat succeeds exactly while the lease holds, token included.
    const holds = (lease: Lease): Promise<boolean> => jobs.heartbeat(lease);
    const ledger = new MemoryEffectLedger(clock, holds, {
      staleReservationSeconds: STALE_SECONDS,
    });
    return Promise.resolve({
      ledger,
      jobs,
      age: (seconds: number) => {
        clock.advance(seconds * 1000);
        return Promise.resolve();
      },
    });
  },
  STALE_SECONDS,
);

waitStoreSuite(
  "MemoryWaitStore",
  () => {
    const clock = new FakeClock();
    const jobs = new MemoryJobStore(clock);
    const waits = new MemoryWaitStore(clock, (job) => jobs.enqueue(job), {
      defaultExpirySeconds: WAIT_EXPIRY_SECONDS,
    });
    return Promise.resolve({ waits, jobs, now: () => clock.now() });
  },
  WAIT_EXPIRY_SECONDS,
);
