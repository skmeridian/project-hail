import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLOSING_MS,
  ENDING_LIMIT_MS,
  endingLimitMs,
  workerDueWork,
} from "../../../src/cli/compose/dueWork.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Db } from "../../../src/core/db.js";
import type { ForgeRegistry } from "../../../src/forge/types.js";
import { minimal } from "../../config/fixtures.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

describe("the due work a worker does after its last job", () => {
  const now = new Date("2031-03-04T12:00:00Z");
  const after = (ms: number): Date => new Date(now.getTime() + ms);

  it("has a minute, or the time that is left before the host ends the process", () => {
    assert.equal(endingLimitMs(now, undefined), ENDING_LIMIT_MS);
    assert.equal(endingLimitMs(now, after(3_600_000)), ENDING_LIMIT_MS);
    assert.equal(endingLimitMs(now, after(CLOSING_MS + 5_000)), 5_000);
    assert.equal(endingLimitMs(now, after(CLOSING_MS)), 0);
    assert.equal(endingLimitMs(now, after(-1)), 0);
  });

  it("begins nothing when no time is left", async () => {
    const asksTheSchedule = async (endsAt?: Date): Promise<boolean> => {
      let asked = false;
      const ask = (): Promise<never> => {
        asked = true;
        return Promise.reject(new Error("an invented outage"));
      };
      const end = workerDueWork({
        config: parseConfig(minimal({ routing: { instance_id: "one" } })),
        clock: new FakeClock(now),
        log: new MemoryLogger(),
        mode: "once",
        capabilities: new Set(),
        host: "worker-a",
        db: { query: ask, transaction: ask, retry: ask } as unknown as Db,
        forges: {
          defaultForgeId: "main",
          get: () => ({ webhooks: {} }),
        } as unknown as ForgeRegistry,
        ...(endsAt === undefined ? {} : { endsAt }),
      });
      await end(false);
      return asked;
    };
    assert.equal(await asksTheSchedule(), true);
    assert.equal(await asksTheSchedule(after(CLOSING_MS + 5_000)), true);
    assert.equal(await asksTheSchedule(after(CLOSING_MS)), false);
  });
});
