import { describe } from "node:test";

import { FakeClock } from "../../fakes/clock.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";
import { mergeLineSuite } from "./mergeLineSuite.js";

describe("the merge line in memory", () => {
  mergeLineSuite(() => new MemoryMergeLine(new FakeClock()));
});
