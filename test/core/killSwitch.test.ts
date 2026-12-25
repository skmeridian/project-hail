import assert from "node:assert/strict";
import { it } from "node:test";

import { RUNTIME_KEY_KILL_SWITCH, killSwitchOn } from "../../src/core/killSwitch.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryRuntimeConfigStore } from "../fakes/memoryRuntimeConfigStore.js";

it("the kill switch is off only when unset or false, and is read again at every check", async () => {
  const store = new MemoryRuntimeConfigStore(new FakeClock());
  assert.equal(await killSwitchOn(store), false);
  for (const value of [true, "off", 0, "", {}, []]) {
    await store.set(RUNTIME_KEY_KILL_SWITCH, value, "test");
    assert.equal(await killSwitchOn(store), true, JSON.stringify(value));
  }
  await store.set(RUNTIME_KEY_KILL_SWITCH, false, "test");
  assert.equal(await killSwitchOn(store), false);
});

it("a kill switch that cannot be read is an error, never off", async () => {
  await assert.rejects(killSwitchOn({ get: () => Promise.reject(new Error("no database")) }));
});
