// Rounds of the fixer that the host could not check: the governor over the real
// Postgres stores, with the rows as the fix handler writes them.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgEffectLedger } from "../../../src/core/effects.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgVerdictLog } from "../../../src/core/verdictsPg.js";
import { PgWorkLog } from "../../../src/core/workLog.js";
import { fixClaimsKey } from "../../../src/pipeline/handlers/fixClaims.js";
import { FIX_SIZE_EFFECT, toFixSizeDetail } from "../../../src/pipeline/limits/fixGrowth.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import { ROUND_STEPS } from "../../../src/pipeline/limits/roundSteps.js";
import { storeGovernor } from "../../../src/pipeline/limits/storeGovernor.js";
import {
  PgConflictTries,
  PgLimitGrantStore,
  PgOptInStore,
  PgStepLedger,
} from "../../../src/pipeline/stores/index.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { systemClock } from "../../workspace/support/harness.js";

const KEY = "octo-org/widgets#7";

describe("fix rounds that the host could not check", () => {
  let testDb: TestDb;
  before(async () => {
    testDb = await openTestDb();
  });
  after(async () => {
    await testDb.close();
  });

  it("are left out at their commit, two at most, and count for the pull request", async () => {
    const { db } = testDb;
    const fence = unfenced("this test has no ownership lease");
    const options = { fence, isShadow: () => false };
    const steps = new PgStepLedger(db, options);
    const effects = new PgEffectLedger(db, { fence });
    const optIns = new PgOptInStore(db, options);
    await optIns.open(KEY, new Date(Date.now() - 60_000).toISOString());
    const ask = storeGovernor({
      isShadow: () => false,
      limitsFor: () => ({
        limits: DEFAULT_LOOP_LIMITS,
        blockingSeverities: ["MAJOR"],
        stages: { internal: "required", external: "off" },
        checksConfigured: true,
      }),
      verdicts: new PgVerdictLog(db, options),
      ...{ steps, effects, optIns },
      conflicts: new PgConflictTries(db, options),
      grants: new PgLimitGrantStore(db, options),
      workLog: new PgWorkLog(db),
      measure: () =>
        Promise.resolve({
          pr: {
            ...{ changedLines: 1, files: 1, excludedLines: 0, excludedFiles: 0 },
            ...{ largestFile: null, counted: [] },
          },
        }),
      clock: systemClock,
      log: new MemoryLogger(),
    });
    const round = async (headSha: string, n: number) => {
      await steps.spend({ threadKey: KEY, headSha, step: ROUND_STEPS.fix });
      const detail = toFixSizeDetail({ size: null, unjudged: "infrastructure" });
      await effects.confirm(KEY, FIX_SIZE_EFFECT, fixClaimsKey(headSha, n), detail);
    };
    const may = async (headSha: string) => {
      const answer = await ask({ threadKey: KEY, headSha, step: "fix" });
      return answer.action === "continue" ? "continue" : answer.reason;
    };
    const { perHead, perPr } = DEFAULT_LOOP_LIMITS.rounds.fix;
    for (let n = 1; n < perHead.max + 2; n += 1) await round("h1", n);
    assert.equal(await may("h1"), "continue");
    await round("h1", perHead.max + 2);
    assert.equal(await may("h1"), "limit-fix-max-rounds-per-head");
    for (let i = perHead.max + 2; i < perPr.max; i += 1) await round(`g${i}`, 1);
    assert.equal(await may("h2"), "limit-fix-max-rounds-per-pr");
  });
});
