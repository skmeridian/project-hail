import { FakeClock } from "../fakes/clock.js";
import { MemoryEffectLedger } from "../fakes/memoryEffectLedger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { jobStoreConformance } from "./jobStoreConformance.js";
import { enqueueIfIdleSuite } from "./suites/enqueueIfIdle.suite.js";

// The in-memory fake must behave like the real store, or worker tests prove nothing.
jobStoreConformance("in-memory fake", ({ mergers }) => {
  const clock = new FakeClock();
  return {
    store: new MemoryJobStore(clock, mergers),
    now: () => clock.now(),
    advance: (ms) => {
      clock.advance(ms);
    },
  };
});

enqueueIfIdleSuite("in-memory fake", () => {
  const clock = new FakeClock();
  const effects = new MemoryEffectLedger(clock);
  return Promise.resolve({ store: new MemoryJobStore(clock, {}, () => effects), effects });
});
