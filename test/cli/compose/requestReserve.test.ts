import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ownedOrNotNow } from "../../../src/cli/compose/ownedJobs.js";
import { requestReserve, reserveOf } from "../../../src/cli/compose/requestReserve.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { JobKind } from "../../../src/core/types.js";
import { RateLimited } from "../../../src/forge/types.js";
import type { ForgeRegistry, RateBudget } from "../../../src/forge/types.js";
import { formatIssueThreadKey } from "../../../src/util/threadKey.js";
import { minimal } from "../../config/fixtures.js";
import { claimedJob } from "../../core/support.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";

const RESET = new Date("2026-01-01T01:00:00.000Z");
const repo = { forgeId: "main", slug: "octo-org/widgets" };

describe("the requests kept for finishing what was begun", () => {
  it("are the configured number, at least a twentieth and at most half of the limit", () => {
    assert.equal(reserveOf(5000, 100), 250);
    assert.equal(reserveOf(5000, 900), 900);
    assert.equal(reserveOf(60, 100), 30);
  });

  const setup = (budgets: Partial<RateBudget>[]) => {
    const host = new FakeCodeHost({ forgeId: "main" });
    host.setRateBudget(
      budgets.map((one) => ({
        ...{ bucket: "core", limit: 5000, remaining: 4000, resetAt: RESET },
        ...one,
      })),
    );
    const log = new MemoryLogger();
    const forges: ForgeRegistry = { defaultForgeId: "main", get: () => host, ids: () => ["main"] };
    return { host, log, reserve: requestReserve(parseConfig(minimal()), forges, log) };
  };
  const job = (kind: JobKind) => ({ kind, threadKey: "octo-org/widgets#7", payload: {} });
  const untilReset = (err: unknown): boolean =>
    err instanceof RateLimited && err.resetAt.getTime() === RESET.getTime();

  it("new work and polling wait for the reset, and the rest goes on", async () => {
    const { reserve, log } = setup([{ remaining: 249 }]);
    for (const kind of ["run.internal-review", "run.external-review", "run.fixer"] as const) {
      await assert.rejects(reserve.beforeJob(job(kind)), untilReset, kind);
    }
    const issue = {
      ...{ kind: "run.build-look" as const, threadKey: formatIssueThreadKey("main", "4711", 12) },
      payload: { repoKey: "octo-org/widgets" },
    };
    await assert.rejects(reserve.beforeJob(issue), untilReset, "work on an issue");
    await assert.rejects(reserve.beforePoll(repo), untilReset);
    for (const kind of ["run.merge", "run.notice", "run.scan", "comment"] as const) {
      await reserve.beforeJob(job(kind));
    }
    assert.deepEqual(
      log.events.map(({ name }) => name),
      ["forge.budget-low.warn"],
      "one warning for a window",
    );
  });

  it("counts GraphQL apart, and leaves out buckets Hail does not spend from", async () => {
    await assert.rejects(
      setup([{}, { bucket: "graphql", remaining: 10 }]).reserve.beforePoll(repo),
    );
    await setup([{}, { bucket: "search", limit: 30, remaining: 0 }]).reserve.beforePoll(repo);
  });

  it("a job of a repository this instance does not hold asks for nothing", async () => {
    const asked: string[] = [];
    const checked = (allowed: boolean) =>
      ownedOrNotNow({
        defaultForgeId: "main",
        decide: () =>
          Promise.resolve(
            allowed
              ? {
                  allowed: true,
                  mode: "shadow",
                  epoch: 1,
                  share: { process: "process-1", since: "then" },
                }
              : { allowed: false, reason: "not-listed" },
          ),
        retryAt: () => RESET,
        now: () => new Date(),
        beforeStart: ({ kind }) => {
          asked.push(kind);
          return Promise.reject(new RateLimited("invented", "primary", RESET));
        },
        log: new MemoryLogger(),
      })(claimedJob("1", "run.fixer"));
    assert.equal(await checked(false), null);
    assert.deepEqual(asked, []);
    // Not "not held": the runner sees the rate limit and its reset time.
    await assert.rejects(checked(true), untilReset);
  });

  it("starts the work when nobody knows what is left", async () => {
    await setup([]).reserve.beforePoll(repo);
    const { host, reserve } = setup([{ remaining: 0 }]);
    host.fail("identity.rateBudget", "transient");
    await reserve.beforePoll(repo);
  });
});
