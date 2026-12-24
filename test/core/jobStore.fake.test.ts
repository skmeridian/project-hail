import { FakeClock } from "../fakes/clock.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { jobStoreSuite } from "./suites/jobStore.suite.js";

jobStoreSuite("MemoryJobStore", (options) => {
  const clock = new FakeClock();
  return Promise.resolve({
    store: new MemoryJobStore(clock, options),
    now: () => clock.now(),
    age: (seconds) => {
      clock.advance(seconds * 1000);
      return Promise.resolve();
    },
  });
});
