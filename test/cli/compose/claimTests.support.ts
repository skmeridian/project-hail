// What the tests of `claimTests.ts` share: a real remote, real checkouts and
// the processes a claim starts.
import assert from "node:assert/strict";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import type { ClaimSettings, ClaimTestCommand } from "../../../src/cli/compose/claimTests.js";
import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import type { FixClaimObservation } from "../../../src/pipeline/protocol/claims.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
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
export const command = (
  name: string,
  args: readonly string[],
  timeoutMs = 60_000,
): HostCommand => ({
  ...{ name, run: [process.execPath, ...args], timeoutMs },
});
export const TEST = "test/a.test.mjs";
export const NAMED: ClaimTestCommand = {
  ...command("claimed test", [
    ...["--test", "--test-reporter=junit", "--test-reporter-destination={report}"],
    ...["--test-name-pattern={name_pattern}", "{file}"],
  ]),
  ...{ files: ["**/*.test.mjs"], report: "junit" },
};
export const SETTINGS: ClaimSettings = {
  setup: [],
  tests: [NAMED],
  harnessPaths: ["**/package.json"],
  testPaths: ["test/**"],
};
/** A test file with the test "counts" and another one that always fails. */
export const suite = (body: string): string =>
  'import assert from "node:assert/strict";\nimport { existsSync, readFileSync } from "node:fs";\n' +
  `import { test } from "node:test";\ntest("counts", () => {\n${body}\n});\n` +
  'test("another", () => { assert.fail("not the named one"); });\n';
export const READS_SOURCE = suite('assert.equal(readFileSync("src/a.txt", "utf8"), "fixed\\n");');
/** A test file whose test passes when the source holds `text`. */
export const reads = (text: string): string =>
  suite(`assert.match(readFileSync("src/a.txt", "utf8"), /${text}/u);`);

/** How one claim is observed. */
export interface ObserveOptions {
  readonly settings?: ClaimSettings;
  readonly test?: string;
  readonly testName?: string;
  /** What the base branch holds beyond the first commit. */
  readonly base?: Record<string, string>;
  /** Claims the commit the pull request started from instead of the agent's. */
  readonly claimBase?: boolean;
  readonly plant?: (cwd: string) => Promise<void>;
  /** No process can be ended: the one copy the claim ran in stays. */
  readonly stuck?: boolean;
}

/** The two commits a pull request starts with, as the origin holds them. */
interface Start {
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
}

/** What {@link claimRig} hands to the tests of one `describe`. */
export interface ClaimRig {
  /** The processes the current test started for its claims. */
  readonly started: SpawnSpec[];
  /** Commits `files` as an agent would, pushes them, and observes claims on that commit. */
  readonly observe: (
    files: Record<string, string>,
    options?: ObserveOptions,
  ) => Promise<FixClaimObservation & { readonly activity: number }>;
  /** The kind of a passing run and what it says about the time before the fix. */
  readonly beforeOf: (
    files: Record<string, string>,
    base?: Record<string, string>,
  ) => Promise<boolean | null | string>;
}

/**
 * Sets up a remote for the tests of the `describe` that calls it, and removes it after them.
 *
 * Tests with the same files on the base branch share one start in the remote:
 * making it takes many git processes, which are slow on Windows. Nothing
 * writes to it, because every push is a dry run; the end checks that. Each
 * claim still gets a checkout of its own.
 */
export function claimRig(): ClaimRig {
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  const started: SpawnSpec[] = [];
  const starts = new Map<string, Promise<Start>>();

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
    const refs = ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/topic-*"];
    const made = (await Promise.all(starts.values())).flatMap((start) => [
      `${start.branch} ${start.headSha}`,
      `${start.baseBranch} ${start.baseSha}`,
    ]);
    const found = await root.git.text(refs, { cwd: origin.url });
    assert.deepEqual(found.split(/\r?\n/u).sort(), made.sort(), "a test changed a shared start");
    await root.dispose();
  });

  const makeStart = async (branch: string, base: Record<string, string>): Promise<Start> => {
    const { git } = root;
    const cwd = origin.seed;
    const baseBranch = `${branch}-base`;
    await git.run(["checkout", "--quiet", "-B", baseBranch, "main"], { cwd });
    const baseSha = await commitFiles(git, cwd, { "package.json": "{}\n", ...base }, "base");
    await git.run(["checkout", "--quiet", "-B", branch], { cwd });
    const headSha = await commitFiles(git, cwd, { "src/a.txt": `${branch}\n` }, "work");
    const refs = [`${baseSha}:refs/heads/${baseBranch}`, `${headSha}:refs/heads/${branch}`];
    await git.run(["push", "--quiet", "origin", ...refs], { cwd });
    return { branch, baseBranch, baseSha, headSha };
  };
  const startOf = (base: Record<string, string>): Promise<Start> => {
    const key = JSON.stringify(base);
    const start = starts.get(key) ?? makeStart(`topic-${String(starts.size + 1)}`, base);
    starts.set(key, start);
    return start;
  };

  const observe: ClaimRig["observe"] = async (files, options = {}) => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const guarded = guardWrites(host, () => "live", { log: new MemoryLogger() });
    const real = createNodeProcessHost();
    const spy: ProcessHost = {
      spawn: (spec) => {
        started.push(spec);
        return real.spawn(spec);
      },
      killTree: (pid) => real.killTree(pid),
      isAlive: (pid) => real.isAlive(pid),
    };
    const processHost = options.stuck === true ? neverGone(spy) : spy;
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
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED, WIDGET: PLANTED },
      sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: [] }),
      scanBuildPush: () => ({ push: true }),
      pushPolicyFor: () => TEST_POLICY,
      lockfilesFor: () => [],
      maxPatchBytes: 100_000,
      claimTests: {
        processHost,
        tracker,
        platform: process.platform,
        settingsFor: () => options.settings ?? SETTINGS,
      },
    });
    const { branch, baseBranch, baseSha, headSha } = await startOf({ ...options.base });
    let activity = 0;
    const checkout = await ports.fixCheckouts.acquire({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, baseBranch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal: new AbortController().signal },
      onActivity: () => {
        activity += 1;
      },
    });
    try {
      const sha = await commitFiles(root.git, checkout.cwd, files, "agent commit");
      await options.plant?.(checkout.cwd);
      assert.equal((await checkout.push("dry-run", await checkout.head())).kind, "would-push");
      const seen = await checkout.observeClaim({
        sha: options.claimBase === true ? baseSha : sha,
        ...{ test: options.test ?? TEST, testName: options.testName ?? "counts" },
      });
      return { ...seen, activity };
    } finally {
      await checkout.release();
      const jobs = path.join(roots.workRoot, "jobs");
      const kept = await readdir(jobs);
      const kinds = tracker.active().map(({ kind }) => kind);
      assert.equal(kept.length, options.stuck === true ? 1 : 0);
      assert.deepEqual(kinds, options.stuck === true ? ["workspace", "process"] : []);
      for (const name of kept) await rm(path.join(jobs, name), { recursive: true });
    }
  };

  const beforeOf: ClaimRig["beforeOf"] = async (files, base = {}) => {
    const { run } = await observe(files, { base });
    return run.kind === "passed" ? run.failedBefore : run.kind;
  };
  return { started, observe, beforeOf };
}
