import { FakeClock } from "../fakes/clock.js";
import { FakeJobStore } from "../fakes/jobStore.js";
import { jobStoreSuite } from "./suites/jobStore.suite.js";

jobStoreSuite("FakeJobStore", (options) => {
  const clock = new FakeClock();
  return Promise.resolve({
    store: new FakeJobStore(clock, options),
    now: () => clock.now(),
    age: (seconds) => {
      clock.advance(seconds * 1000);
      return Promise.resolve();
    },
  });
});
