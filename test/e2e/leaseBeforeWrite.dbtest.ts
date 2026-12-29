// A worker stalls past its lease while its agent runs. Another worker has the
// job by the time the agent answers. Real leases in Postgres, real git, and
// the write guard in live mode; the agent and the code host are fakes.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { composeCheckouts } from "../../src/cli/compose/checkouts.js";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import { runJob } from "../../src/core/jobRunner.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import type { ClaimedJob } from "../../src/core/types.js";
import { createFixHandler } from "../../src/pipeline/handlers/fix.js";
import type { FixCheckoutPort } from "../../src/pipeline/handlers/fixPorts.js";
import { verdictDetail } from "../../src/pipeline/handlers/reviewPrompt.js";
import { createNodeProcessHost } from "../../src/runners/process/nodeProcessHost.js";
import { stopNotice } from "../core/support/stopNotice.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryResourceTracker } from "../fakes/resourceTracker.js";
import { THREAD, answer, world } from "../pipeline/handlers/support.js";
import type { World } from "../pipeline/handlers/support.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../workspace/support/harness.js";
import type { Origin, TempRoot } from "../workspace/support/harness.js";
import { TEST_POLICY } from "../workspace/support/rig.js";
import { ON_MAIN } from "../fakes/reviewedBase.js";

const KIND = "run.fixer";

describe("a worker that lost its job to another one", () => {
  let root: TempRoot;
  let origin: Origin;
  let scratch: TestDb;
  let queue: PgJobStore;
  let branchNo = 0;
  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    for (const name of ["work", "host"]) await mkdir(path.join(root.dir, name));
  });
  // A schema of its own for each test: lost claims are counted per thread, beyond one job.
  beforeEach(async () => {
    scratch = await openTestDb();
    queue = new PgJobStore(scratch.db, { fence: unfenced("one test"), onExhausted: stopNotice });
  });
  afterEach(() => scratch.close());
  after(() => root.dispose());

  const claim = async (workerId: string): Promise<ClaimedJob> => {
    const claimed = await queue.claim({ workerId, includeKinds: [KIND] });
    assert.ok(claimed !== null, `${workerId} got the job`);
    return claimed;
  };
  /** The holder falls silent, a reap takes the job back, and worker B claims it. */
  const takeOver = async (): Promise<ClaimedJob> => {
    await scratch.db.query("UPDATE job SET heartbeat_at = now() - interval '1 hour'");
    await queue.reap(300);
    await scratch.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
    return claim("host-b:1:g1");
  };

  /** A pull request with one finding, whose fixer commits for real, and a way to run a claim of its job. */
  const scene = async () => {
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const sha = await origin.commit(branch, { "src/widget.ts": "const widget = 1;\n" }, "work");
    const w: World = world({ head: { branch, sha, cloneUrl: origin.url } });
    await w.verdicts.record({
      ...{ threadKey: THREAD, headSha: sha, source: "internal", verdict: "changes", cycle: 1 },
      detail: {
        ...verdictDetail(
          "A problem.",
          [{ id: "F1", severity: "MAJOR", title: "Not closed", body: "Close it." }],
          false,
        ),
        ...ON_MAIN,
      },
    });
    const real = await composeCheckouts({
      ...{ workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") },
      ...{ forges: w.deps.forges, tracker: new MemoryResourceTracker(), clock: systemClock },
      artifacts: { save: () => Promise.resolve({ id: "patch-1" }) as never },
      shadowCommits: {
        save: () => Promise.reject(new Error("no commit is stored here")),
        read: () => Promise.resolve(null),
      },
      ...{ log: new MemoryLogger(), hostname: "host-a", identity: TEST_IDENTITY },
      ...{
        hostEnv: process.env,
        sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: [] }),
        scanBuildPush: () => ({ push: true }),
        pushPolicyFor: () => TEST_POLICY,
        lockfilesFor: () => [],
        maxPatchBytes: 100_000,
      },
      fixChecks: {
        processHost: createNodeProcessHost(),
        tracker: new MemoryResourceTracker(),
        platform: process.platform,
        settingsFor: () => ({
          ...{ setup: [], commands: [], maxOutputChars: 0, recheckMs: 0 },
          knownFailures: "push" as const,
        }),
      },
    });
    const hooks = {
      beforePush: (): void => undefined,
      afterPush: (): Promise<void> => Promise.resolve(),
    };
    /** Heads that reached the origin, in order. */
    const pushes: string[] = [];
    const fixCheckouts: FixCheckoutPort = {
      acquire: async (request) => {
        const checkout = await real.fixCheckouts.acquire(request);
        return {
          ...checkout,
          push: async (mode, commit) => {
            hooks.beforePush();
            const outcome = await checkout.push(mode, commit);
            if (outcome.kind === "pushed") {
              pushes.push(outcome.head);
              w.host.pushHead(w.pr, outcome.head);
              await hooks.afterPush();
            }
            return outcome;
          },
        };
      },
    };
    const agentStep = w.deps.agentStep;
    assert.ok(agentStep !== undefined);
    const registry = createHandlerRegistry();
    registry.register(
      KIND,
      createFixHandler({ ...w.deps, agentStep: { ...agentStep, fixCheckouts } }),
    );
    const run = (claimed: ClaimedJob) =>
      runJob(
        // A stalled worker's timer does not run either: only what is asked before a write can notice.
        { store: queue, registry, clock: systemClock, log: w.log, heartbeatMs: 3_600_000 },
        claimed,
      );
    /** The agent of one run: it commits, then `meanwhile` happens. */
    const fixer = (meanwhile: () => Promise<void> = () => Promise.resolve()) =>
      w.agents.script(async (runner, request) => {
        const files = { "src/widget.ts": "const widget = 2;\n" };
        const commit = await commitFiles(root.git, request.cwd, files, "close the widget");
        await meanwhile();
        return answer(() => ({
          ...{ summary: "Closed.", startHead: sha, commits: [commit] },
          dispositions: [{ finding: "F1", kind: "fixed", sha: commit }],
          ...{ evidence: [], threadReplies: [] },
        }))(runner, request);
      });
    await queue.enqueue({ kind: KIND, threadKey: THREAD, dedupeKey: "fix", payload: {} });
    const remote = () => root.git.text(["rev-parse", `refs/heads/${branch}`], { cwd: origin.url });
    return { w, sha, run, fixer, hooks, pushes, remote };
  };

  it("pushes and posts nothing; the new holder finishes, with one push", async () => {
    const { w, sha, run, fixer, pushes, remote } = await scene();
    let second: ClaimedJob | undefined;
    fixer(async () => {
      second = await takeOver();
    });
    assert.equal(await run(await claim("host-a:1:g1")), "lease-lost");
    assert.deepEqual(pushes, []);
    assert.equal(await remote(), sha, "the branch did not move");
    assert.deepEqual(w.posted(), []);

    assert.ok(second !== undefined);
    fixer();
    assert.equal(await run(second), "done");
    assert.equal(pushes.length, 1);
    assert.equal(await remote(), pushes[0]);
    assert.equal(w.posted().length, 1);
  });

  it("pushes nothing when the repository changes hands after the last check of the handler", async () => {
    const { w, sha, run, fixer, hooks, pushes, remote } = await scene();
    fixer();
    hooks.beforePush = () => {
      w.harness.epoch += 1;
    };
    assert.equal(await run(await claim("host-a:1:g1")), "requeued");
    assert.deepEqual(pushes, []);
    assert.equal(await remote(), sha, "the branch did not move");
    assert.deepEqual(w.posted(), []);
  });

  it("posts nothing either when it loses the job right after its push", async () => {
    const { w, run, fixer, hooks, pushes } = await scene();
    let second: ClaimedJob | undefined;
    hooks.afterPush = async () => {
      second = await takeOver();
    };
    fixer();
    assert.equal(await run(await claim("host-a:1:g1")), "lease-lost");
    assert.ok(second !== undefined, "the job was taken over");
    assert.equal(pushes.length, 1);
    assert.deepEqual(w.posted(), []);
  });
});
