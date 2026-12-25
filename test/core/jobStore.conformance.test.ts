import { FakeClock } from "../fakes/clock.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { jobStoreConformance } from "./jobStoreConformance.js";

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
