// What the tests of `composeCheckouts` share: a real remote, the checkouts
// composed against it, and the values each test resets. The state lives on
// the rig, so each file registers this set-up once and none of it is copied.
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import type { CheckoutPorts, RunClaimedTest } from "../../../src/cli/compose/checkouts.js";
import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import type { NewPreservedWork, PreservedWorkEntry } from "../../../src/core/artifacts.js";
import type { ShadowChange, ShadowCommit } from "../../../src/core/shadowCommits.js";
import { MemoryBuildResults } from "../../fakes/buildResults.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import type { ForgeRegistry, PullRequest } from "../../../src/forge/types.js";
import type { FixCheckout } from "../../../src/pipeline/handlers/fixPorts.js";
import type { CheckoutRequest } from "../../../src/pipeline/handlers/ports.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { LockfileRegeneration } from "../../../src/workspace/types.js";
import type { PushDecision } from "../../../src/security/gate.js";
import type { TestRuns, TestTarget } from "../../../src/cli/compose/claimTests.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  makeOrigin,
  makeTempRoot,
  MemoryTracker,
  RecordingExec,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";
import { TEST_POLICY } from "../../workspace/support/rig.js";

function ready<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`the checkout rig has no ${name} yet`);
  return value;
}

/**
 * The remote and the per-test values. Fields a test assigns (`mode`, `locks`,
 * `kept`) are the same bindings the composed ports read.
 */
export class CheckoutsRig {
  #root: TempRoot | undefined;
  #origin: Origin | undefined;
  #roots: { readonly workRoot: string; readonly hostRoot: string } | undefined;
  #branchNo = 0;

  mode: WriteMode = "live";
  host = new FakeCodeHost();
  tracker = new MemoryTracker();
  saved: NewPreservedWork[] = [];
  kept: ShadowCommit[] = [];
  results = new MemoryBuildResults();
  changes: (ShadowChange | null)[] = [];
  log = new MemoryLogger();
  exec = new RecordingExec();
  /** The environment of the worker. */
  workerEnv: NodeJS.ProcessEnv = process.env;
  /** What `checks.commands` holds in the test that runs. */
  checks: readonly HostCommand[] = [];
  /** What `sync.lockfiles` holds in the test that runs. */
  locks: readonly LockfileRegeneration[] = [];

  constructor() {
    before(() => this.#open());
    beforeEach(() => {
      this.#reset();
    });
    after(() => this.#close());
  }

  get root(): TempRoot {
    return ready(this.#root, "root");
  }

  get origin(): Origin {
    return ready(this.#origin, "origin");
  }

  get roots(): { readonly workRoot: string; readonly hostRoot: string } {
    return ready(this.#roots, "roots");
  }

  async compose(
    runClaimedTest?: RunClaimedTest,
    testRuns?: (target: TestTarget) => TestRuns | null,
    scanBuildPush: (repo: PullRequest["ref"]["repo"], diff: string) => PushDecision = () => ({
      push: true,
    }),
  ): Promise<CheckoutPorts> {
    const guarded = guardWrites(this.host, () => this.mode, { log: new MemoryLogger() });
    const forges: Pick<ForgeRegistry, "get"> = { get: () => guarded };
    return composeCheckouts({
      ...this.roots,
      forges,
      tracker: this.tracker,
      artifacts: {
        save: (work): Promise<PreservedWorkEntry> => {
          this.saved.push(work);
          const { patch, ...rest } = work;
          const taken = { takenAt: null, takenBy: null };
          return Promise.resolve({ ...rest, ...taken, bytes: patch.length, sha256: "" });
        },
        latestOpenOn: (threadKey, baseSha) => {
          const work = [...this.saved]
            .reverse()
            .find((item) => item.threadKey === threadKey && item.baseSha === baseSha);
          if (work === undefined) return Promise.resolve(null);
          const { patch, ...entry } = work;
          return Promise.resolve({
            ...entry,
            bytes: patch.length,
            sha256: "",
            takenAt: null,
            takenBy: null,
          });
        },
        entry: (id) => {
          const work = this.saved.find((item) => item.id === id);
          if (work === undefined) return Promise.resolve(null);
          const { patch, ...entry } = work;
          return Promise.resolve({
            ...entry,
            bytes: patch.length,
            sha256: "",
            takenAt: null,
            takenBy: null,
          });
        },
        read: (id) => {
          const work = this.saved.find((item) => item.id === id);
          return Promise.resolve(work === undefined ? null : new Uint8Array(work.patch));
        },
        take: () => Promise.resolve(true),
      },
      shadowCommits: {
        save: (_thread, commit, change) => {
          this.kept.push(commit);
          this.changes.push(change);
          return Promise.resolve();
        },
        read: (_thread, sha) =>
          Promise.resolve(this.kept.find((commit) => commit.headSha === sha) ?? null),
      },
      buildResults: this.results,
      clock: systemClock,
      log: this.log,
      hostname: "host-a",
      hostEnv: this.workerEnv,
      identity: TEST_IDENTITY,
      sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: ["**/*.gen.txt"] }),
      scanBuildPush,
      pushPolicyFor: () => TEST_POLICY,
      lockfilesFor: () => this.locks,
      maxPatchBytes: 100_000,
      exec: this.exec,
      fixChecks: {
        ...{ processHost: createNodeProcessHost(), platform: process.platform },
        tracker: new MemoryResourceTracker(),
        settingsFor: () => ({
          ...{ setup: [], commands: this.checks, maxOutputChars: 1_000, recheckMs: 600_000 },
          knownFailures: "push" as const,
        }),
      },
      ...(runClaimedTest === undefined ? {} : { runClaimedTest }),
      ...(testRuns === undefined ? {} : { testRuns }),
    });
  }

  /** A pull request on a branch of its own, and the request for a checkout of its head. */
  async requestFor(
    more: Record<string, string> = {},
  ): Promise<CheckoutRequest & { readonly branch: string }> {
    const branch = `topic-${String((this.#branchNo += 1))}`;
    await this.origin.branch(branch, "main");
    const headSha = await this.origin.commit(
      branch,
      { "src/a.txt": `${branch}\n`, ...more },
      "work",
    );
    const pull: PullRequest = this.host.addPr({
      slug: "octo-org/widgets",
      headBranch: branch,
      headSha,
    });
    return {
      ...{ pull, headSha, branch, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal: new AbortController().signal },
    };
  }

  remoteHead(branch: string): Promise<string> {
    return this.root.git.text(["rev-parse", `refs/heads/${branch}`], { cwd: this.origin.url });
  }

  pushCredentialCalls(): number {
    return this.host.callsTo("identity.pushCredentials").length;
  }

  async withFix(
    ports: CheckoutPorts,
    request: CheckoutRequest,
    use: (checkout: FixCheckout) => Promise<void>,
  ): Promise<void> {
    const checkout = await ports.fixCheckouts.acquire(request);
    try {
      await use(checkout);
    } finally {
      await checkout.release();
    }
    assert.deepEqual(this.tracker.active(), [], "both directories are gone from the ledger");
  }

  async #open(): Promise<void> {
    this.#root = await makeTempRoot();
    this.#origin = await makeOrigin(this.#root);
    this.#roots = {
      workRoot: path.join(this.#root.dir, "work"),
      hostRoot: path.join(this.#root.dir, "host"),
    };
    await mkdir(this.#roots.workRoot);
    await mkdir(this.#roots.hostRoot);
  }

  #reset(): void {
    this.mode = "live";
    this.host = new FakeCodeHost();
    this.host.addRepo("octo-org/widgets");
    // The fake forge has no git server: its clone URL is the origin of the test.
    Object.assign(this.host.repo, { cloneUrl: () => this.origin.url });
    this.tracker = new MemoryTracker();
    this.saved = [];
    this.kept = [];
    this.results = new MemoryBuildResults();
    this.changes = [];
    this.log = new MemoryLogger();
    this.exec = new RecordingExec();
    this.checks = [];
    this.locks = [];
  }

  async #close(): Promise<void> {
    assert.deepEqual(await readdir(path.join(this.roots.workRoot, "jobs")), []);
    await this.root.dispose();
  }
}

/** The rig for the `describe` that calls it. */
export function checkoutsRig(): CheckoutsRig {
  return new CheckoutsRig();
}
