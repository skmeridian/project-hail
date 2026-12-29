// What the tests of `fixChecks.ts` share: a real remote, real checkouts and
// the processes the checks start.
import assert from "node:assert/strict";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import type { FixCheckSettings } from "../../../src/cli/compose/fixChecks.js";
import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import { CHECKOUT_OF } from "../../../src/core/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { CheckRun, ProvingTest } from "../../../src/pipeline/handlers/fixPorts.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { ProcessHost, SpawnSpec } from "../../../src/runners/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { neverGone } from "../../fakes/processHost.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";
import { TEST_POLICY } from "../../workspace/support/rig.js";

export const PLANTED = "planted-value-nobody-may-see";
/** A command that runs a line of JavaScript. */
export const js = (name: string, code: string, timeoutMs = 60_000): HostCommand => ({
  ...{ name, run: [process.execPath, "-e", code], timeoutMs },
});
/** Passes only without the fix, so a failure is the fix's. */
export const UNFIXED =
  'if (require("fs").readFileSync("src/a.txt", "utf8").startsWith("topic-")) process.exit(0);';
/** Fails unless `src/a.txt` holds the fix. */
export const READS = js(
  "reads",
  'const t = require("fs").readFileSync("src/a.txt", "utf8"); console.log("saw " + t.trim()); if (t !== "fixed\\n" && !t.startsWith("topic-")) process.exit(3);',
);
export const INSTALL = js("install", 'require("fs").writeFileSync("installed", "")');

/**
 * A remote and checkouts for the tests of one `describe`. `started` holds the
 * processes of the test that runs.
 */
export function checkRig() {
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  const started: SpawnSpec[] = [];
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
  });
  beforeEach(() => {
    started.length = 0;
  });
  after(async () => {
    await root.dispose();
  });

  /** A fixer's checkout of a new branch, and the ledger of what it holds. */
  const open = async (
    settings: Partial<FixCheckSettings>,
    signal = new AbortController().signal,
    stuck = false,
    more: Record<string, string> = {},
  ) => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const guarded = guardWrites(host, () => "shadow", { log: new MemoryLogger() });
    const real = createNodeProcessHost();
    const spy: ProcessHost = {
      spawn: (spec) => {
        started.push(spec);
        return real.spawn(spec);
      },
      killTree: (pid) => real.killTree(pid),
      isAlive: (pid) => real.isAlive(pid),
    };
    const processHost = stuck ? neverGone(spy) : spy;
    const tracker = new MemoryResourceTracker();
    const ports = await composeCheckouts({
      ...{ ...roots, forges: { get: () => guarded }, tracker, clock: systemClock },
      artifacts: {
        save: () => Promise.reject(new Error("no work is preserved here")),
        latestOpenOn: () => Promise.resolve(null),
        read: () => Promise.resolve(null),
        take: () => Promise.resolve(false),
      },
      shadowCommits: {
        save: () => Promise.reject(new Error("no commit is stored here")),
        read: () => Promise.resolve(null),
      },
      ...{ log: new MemoryLogger(), hostname: "host-a", identity: TEST_IDENTITY },
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED },
      ...{
        sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: [] }),
        scanBuildPush: () => ({ push: true }),
        pushPolicyFor: () => TEST_POLICY,
        lockfilesFor: () => [],
        maxPatchBytes: 100_000,
      },
      fixChecks: {
        ...{ processHost, tracker, platform: process.platform },
        settingsFor: () => ({
          setup: [],
          commands: [],
          maxOutputChars: 1_000,
          recheckMs: 600_000,
          knownFailures: "push" as const,
          ...settings,
        }),
      },
    });
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const headSha = await origin.commit(branch, { "src/a.txt": `${branch}\n`, ...more }, "work");
    const checkout = await ports.fixCheckouts.acquire({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal },
    });
    return { checkout, tracker };
  };

  /**
   * Commits `files` as an agent would and runs the checks on them. Asserts
   * that nothing is left behind, or, with `stuck`, where no process can be
   * ended, exactly the copy the first command ran in.
   */
  const check = async (
    settings: Partial<FixCheckSettings>,
    files: Record<string, string> | null = { "src/a.txt": "fixed\n" },
    plant: (cwd: string) => Promise<void> = () => Promise.resolve(),
    signal = new AbortController().signal,
    stuck = false,
    proofs: readonly ProvingTest[] = [],
  ): Promise<CheckRun> => {
    const { checkout, tracker } = await open(settings, signal, stuck);
    try {
      if (files !== null) await commitFiles(root.git, checkout.cwd, files, "agent commit");
      await plant(checkout.cwd);
      const head = await checkout.head();
      const run = await checkout.runChecks(head, proofs, signal);
      assert.equal(await checkout.head(), head);
      return run;
    } finally {
      await checkout.release();
      const jobs = path.join(roots.workRoot, "jobs");
      const kept = (await readdir(jobs)).map((name) => path.join(jobs, name));
      const rows = tracker.active();
      const cwds = started.map(({ cwd }) => path.dirname(cwd));
      assert.deepEqual(kept, stuck ? cwds : []);
      // The janitor waits for the process, because both rows have one owner.
      const owner = { kind: "job", id: "job-1" };
      assert.deepEqual(
        rows.map((row) => [row.kind, row.owner]),
        stuck ? ["workspace", "process"].map((kind) => [kind, owner]) : [],
      );
      // The limit of left checkouts per pull request counts the copy.
      for (const row of rows.filter(({ kind }) => kind === "workspace")) {
        assert.equal(row.meta?.[CHECKOUT_OF], "octo-org/widgets#7");
        assert.ok(row.expiresAt !== undefined && row.expiresAt <= systemClock.now());
      }
      for (const dir of kept) await rm(dir, { recursive: true });
    }
  };

  return { check, open, started, root: () => root };
}
