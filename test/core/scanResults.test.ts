import { FakeClock } from "../fakes/clock.js";
import { MemoryScanResultStore } from "../fakes/scanResultStore.js";
import { scanResultContract } from "./scanResults.contract.js";

scanResultContract("memory", () => Promise.resolve(new MemoryScanResultStore(new FakeClock())));
