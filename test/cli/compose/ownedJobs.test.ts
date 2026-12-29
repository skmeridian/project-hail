import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { followStops } from "../../../src/cli/compose/configNow.js";
import { ownershipOf } from "../../../src/cli/compose/handlerDeps.js";
import { ownedOrNotNow } from "../../../src/cli/compose/ownedJobs.js";
import { parseConfig } from "../../../src/config/parse.js";
import { createHandlerRegistry } from "../../../src/core/handlers.js";
import { runJob } from "../../../src/core/jobRunner.js";
import { minimal } from "../../config/fixtures.js";
import { claimedJob } from "../../core/support.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryJobStore } from "../../fakes/memoryJobStore.js";
import { MemoryRetryBudget } from "../../fakes/memoryRetryBudget.js";

const FILE = { kind: "file", path: "hail.yaml", chosenBy: "option" } as const;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SERVED = minimal({
  repos: { "octo-org/gadgets": { mode: "shadow" }, "octo-org/widgets": { mode: "shadow" } },
});
/** Half of the file above: valid, and one repository short. */
const HALF = minimal({ repos: { "octo-org/gadgets": { mode: "shadow" } } });
const OFF = minimal({ repos: { "octo-org/widgets": { mode: "off" } } });

/** One review job of octo-org/widgets, and a worker that follows a file the test changes. */
async function setup() {
  const file = { text: JSON.stringify(SERVED) };
  const [clock, log] = [new FakeClock(), new MemoryLogger()];
  const [store, retryBudget] = [new MemoryJobStore(clock), new MemoryRetryBudget()];
  const config = parseConfig(SERVED);
  const input = {
    ...{ config, instanceId: "hail-a" },
    configNow: followStops(
      config,
      {
        origin: FILE,
        files: { readText: () => Promise.resolve(file.text) },
        clock: { sleep: () => Promise.resolve() },
      },
      { log, warn: () => undefined },
    ).reread,
    forges: { defaultForgeId: "main", ids: () => ["main"], get: () => assert.fail("not asked") },
    identities: { leaseKeyOf: () => "repo:11" },
    ownership: {
      owner: () =>
        Promise.resolve({
          ...{ repoId: "repo:11", instanceId: "hail-a", epoch: 3 },
          share: { process: "process-1", since: "then" },
          ...{ claimedAt: clock.now(), expiresAt: new Date(clock.now().getTime() + MINUTE) },
        }),
    },
  };
  const registry = createHandlerRegistry();
  let agents = 0;
  registry.register("run.internal-review", () => {
    agents += 1;
    return Promise.resolve({ kind: "done", summary: "reviewed" });
  });
  const preflight = ownedOrNotNow({
    ...{ defaultForgeId: "main", log, now: () => clock.now() },
    decide: (repo) => ownershipOf(input, repo),
    retryAt: () => new Date(clock.now().getTime() + 5_000),
  });
  const headReader = { headOf: () => Promise.resolve("a".repeat(40)) };
  await store.enqueue({
    ...{ kind: "run.internal-review", threadKey: "octo-org/widgets#7", dedupeKey: "review:7" },
    payload: { headSha: "a".repeat(40) },
  });
  return {
    file,
    clock,
    /** Takes the job when it is due. Null: nothing is due. */
    look: async () => {
      const claimed = await store.claim({ workerId: "host-a:1:g1" });
      if (claimed === null) return null;
      return runJob({ store, registry, clock, log, preflight, retryBudget, headReader }, claimed);
    },
    job: async () => (await store.list({ threadKey: "octo-org/widgets#7" }))[0],
    kinds: async () => (await store.list({})).map(({ kind }) => kind),
    agents: () => agents,
  };
}

it("a job of an issue whose repository cannot be told is refused, and nobody is asked about it", async () => {
  const log = new MemoryLogger();
  const check = ownedOrNotNow({
    ...{ defaultForgeId: "main", log, now: () => new Date(), retryAt: () => new Date() },
    decide: () => assert.fail("not asked"),
  });
  const claimed = claimedJob("1", "run.build-look");
  for (const payload of [{}, { repoKey: "octo-org/widgets@other" }, { repoKey: "no slug" }]) {
    const job = { ...claimed.job, threadKey: "issue:main@4711#12", payload };
    const ended = await check({ ...claimed, job });
    assert.deepEqual([ended?.kind, ended?.reason], ["ignored", "issue-repository-unknown"]);
  }
  assert.equal(log.events.length, 3);
});

describe("the jobs of a repository that the configuration file drops", () => {
  for (const [name, text] of [
    ["a file read while it was being written", HALF],
    ["a repository that was switched off", OFF],
  ] as const) {
    it(`wait and go on by themselves: ${name}`, async () => {
      const { file, clock, look, job, agents } = await setup();
      file.text = JSON.stringify(text);
      assert.equal(await look(), "requeued");
      assert.equal(await look(), null, "not due yet");
      file.text = JSON.stringify(SERVED);
      clock.advance(5 * MINUTE);
      assert.equal(agents(), 0, "no agent started meanwhile");
      assert.equal(await look(), "done");
      assert.equal(agents(), 1);
      assert.equal((await job())?.attempts, 1, "the wait cost no attempt");
    });
  }

  it("wait for days without using up a bound, and start no agent", async () => {
    const { file, clock, look, agents } = await setup();
    file.text = JSON.stringify(HALF);
    for (let looks = 0; looks < 13 * 24 * 12; looks += 1) {
      assert.equal(await look(), "requeued");
      clock.advance(5 * MINUTE);
    }
    assert.equal(agents(), 0);
    file.text = JSON.stringify(SERVED);
    assert.equal(await look(), "done");
  });

  it("end without a notice after two weeks", async () => {
    const { file, clock, look, job, kinds, agents } = await setup();
    file.text = JSON.stringify(HALF);
    assert.equal(await look(), "requeued");
    clock.advance(14 * DAY - 1);
    assert.equal(await look(), "requeued");
    clock.advance(5 * MINUTE);
    assert.equal(await look(), "ignored");
    assert.equal((await job())?.outcome?.reason, "repository-not-listed");
    assert.deepEqual(await kinds(), ["run.internal-review"]);
    assert.equal(agents(), 0);
  });
});
