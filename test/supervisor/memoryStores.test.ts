import { FakeClock } from "../fakes/clock.js";
import { MemoryGenerationStore, MemoryReloadRequestStore } from "./memoryStores.js";
import { storeContract } from "./storeContract.js";

const clock = new FakeClock();
const stores = {
  generations: new MemoryGenerationStore(clock),
  reloads: new MemoryReloadRequestStore(clock),
};

storeContract("memory", () => stores);
