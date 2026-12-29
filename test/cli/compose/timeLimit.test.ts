import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ComposeError } from "../../../src/cli/compose/runtime.js";
import {
  claimWindow,
  JOB_MARGIN_MS,
  jobBounds,
  SHORT_JOB_MS,
  START_MARGIN_MS,
} from "../../../src/cli/compose/timeLimit.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { JobKind, JobNeed } from "../../../src/core/types.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";

const MIN = 60_000;
const agent = (timeout: string): Raw => ({
  ...{ type: "cli", adapter: "example.json", auth: { mode: "subscription" }, timeout },
});
const command = (name: string, timeout: string): Raw => ({ name, run: ["example-tool"], timeout });
const configuredRaw = (repo: Raw = {}, mode = "shadow"): Raw => ({
  ...minimal(),
  agents: { quick: agent("10m"), slow: agent("40m"), spare: agent("50m") },
  defaults: {
    trust: { maintainers: [{ id: "1001", login: "alice" }] },
    roles: {
      review: { agents: ["quick"] },
      fix: { agents: ["quick", "slow"], failover: ["spare"] },
    },
  },
  repos: { "octo-org/widgets": { mode, ...repo } },
});
const configured = (repo?: Raw, mode?: string) => parseConfig(configuredRaw(repo, mode));
const bound = (kind: JobKind, repo?: Raw, mode?: string): number =>
  ((jobBounds(configured(repo, mode)).get(kind) ?? 0) - JOB_MARGIN_MS) / MIN;

describe("the longest a job may take", () => {
  it("is two runs of the slowest agent of the role, on top of the margin", () => {
    assert.equal(bound("run.internal-review"), 20);
    assert.equal(bound("run.fixer", { fix: { enabled: true } }), 100, "failover agents count");
  });

  it("adds the setup of the checkout, the checks before a push and one claimed test, with the fix and without it", () => {
    const checks = {
      setup: [command("install", "5m")],
      commands: [command("lint", "3m"), command("test", "4m")],
      claim_tests: [
        {
          files: ["test/**"],
          run: ["example-tool", "{file}", "{name}", "{report}"],
          report: "junit",
          timeout: "6m",
        },
      ],
    };
    const plain = 100 + 12 + 2 * (5 + 6);
    const prepared = plain + 5;
    const fixer = (fix: Raw, more: Raw = {}) =>
      bound("run.fixer", { fix: { enabled: true, ...fix }, checks: { ...checks, ...more } });
    assert.equal(fixer({}), prepared + 2 * 30, "a failed command runs again, and without the fix");
    assert.equal(fixer({}, { recheck_timeout: "8m" }), prepared + 2 * 8);
    assert.equal(
      fixer({ verify_checks: false }),
      plain,
      "no setup for the agent, nothing run again",
    );
    assert.equal(fixer({}, { commands: [] }), prepared - 7, "nothing to run again");
  });

  it("counts a build with every correction of its own, and nothing where building is off", () => {
    const checks = {
      ...{ setup: [command("install", "5m")], commands: [command("test", "4m")] },
      recheck_timeout: "8m",
    };
    const look = (build: Raw) => bound("run.build-look", { checks, build });
    const once = 100 + 5 + 4 + 2 * 8;
    assert.equal(look({ enabled: true, corrections: 0 }), 5 + once);
    assert.equal(look({ enabled: true, corrections: 2 }), 5 + 3 * once);
    assert.equal(look({}), 0);
  });

  it("counts the agent that settles a conflict and the checks of the merge", () => {
    const checks = {
      setup: [command("install", "5m")],
      commands: [command("test", "4m")],
      recheck_timeout: "8m",
    };
    const minutes = (more: Raw): number => bound("run.resolve-conflict", { checks, ...more });
    const fix = { enabled: true };
    assert.equal(minutes({ fix }), 100 + 9 + 2 * 8, "without a role of its own: the agents of fix");
    assert.equal(minutes({ fix: { ...fix, verify_checks: false } }), 100);
    assert.equal(minutes({ fix: { enabled: false } }), 0, "nobody settles it");
    assert.equal(minutes({ fix, sync: { resolve_conflicts: false } }), 0);
    const roles = { review: { agents: ["quick"] }, resolve: { agents: ["quick"] } };
    assert.equal(minutes({ fix: { enabled: false }, roles }), 20 + 9 + 2 * 8);
  });

  it("counts the commands that rebuild lockfiles, for an update and for a conflict", () => {
    const lockfiles = ["a.lock", "b.lock"].map((path) => ({
      ...{ path, regenerate: ["example-tool"], timeout: "7m" },
    }));
    const fix = { enabled: true };
    assert.equal(bound("run.update-branch", { sync: { lockfiles } }), 14);
    assert.equal(bound("run.update-branch", { sync: { lockfiles, policy: "never" } }), 0);
    assert.equal(bound("run.resolve-conflict", { fix, sync: { lockfiles } }), 100 + 14);
  });

  it("is two runs of the slowest agent of the slowest external reviewer that is one", () => {
    const local = (...agents: string[]): Raw => ({ type: "agent", agents });
    const config = (external: string) =>
      parseConfig({
        ...configuredRaw({
          external_review: { reviewers: ["one", "two"] },
          review: { external },
        }),
        reviewers: { one: local("quick"), two: { ...local("quick"), failover: ["slow"] } },
      });
    const minutes = (external: string): number =>
      ((jobBounds(config(external)).get("run.external-agent") ?? 0) - JOB_MARGIN_MS) / MIN;
    assert.equal(minutes("required"), 80);
    assert.equal(minutes("off"), 0);
  });

  it("counts every audit twice for a scan: at the head and where the branch started", () => {
    const source = (name: string, timeout: string): Raw => ({
      ...{ type: "command", name, run: ["widget-audit"], format: "npm-audit", timeout },
    });
    const vulnerabilities = { sources: [source("one", "2m"), source("two", "3m")] };
    assert.equal(bound("run.scan", { security: { vulnerabilities } }), 10);
  });

  it("is the margin alone for what is switched off, and a minute for a short job", () => {
    assert.equal(bound("run.fixer", { fix: { enabled: false } }), 0);
    assert.equal(bound("run.internal-review", {}, "off"), 0, "the repository is not served");
    assert.equal(jobBounds(configured()).get("run.merge"), SHORT_JOB_MS);
  });
});

describe("claims under a time limit", () => {
  const startedAt = new Date("2026-01-01T00:00:00Z");
  const after = (ms: number): Date => new Date(startedAt.getTime() + ms);
  const AGENT = new Set<JobNeed>(["workspace", "agent"]);
  const config = configured({ fix: { enabled: true } });
  const fixer = 100 * MIN + JOB_MARGIN_MS;
  const review = 20 * MIN + JOB_MARGIN_MS;
  const open = (limitMs: number, needs: ReadonlySet<JobNeed> = AGENT) =>
    claimWindow(config, needs, { startedAt, limitMs });

  it("starts exactly when the longest kind still fits after the start margin", () => {
    assert.throws(
      () => open(fixer + START_MARGIN_MS - 1),
      (error) =>
        error instanceof ComposeError &&
        /too short for run\.fixer, run\.resolve-conflict: .*at least 116m\..*agents\.\*\.timeout/u.test(
          error.message,
        ),
    );
    assert.deepEqual(open(fixer + START_MARGIN_MS).excluded(after(START_MARGIN_MS)), []);
  });

  it("drops each kind when it no longer fits, and short jobs last", () => {
    const limit = 3 * 60 * MIN;
    const window = open(limit);
    assert.deepEqual(window.excluded(after(limit - fixer)), []);
    // The agents of `fix` settle conflicts too.
    const longest = ["run.fixer", "run.resolve-conflict"];
    assert.deepEqual(window.excluded(after(limit - fixer + 1)), longest);
    const late = window.excluded(after(limit - review + 1));
    assert.ok(late.includes("run.internal-review") && !late.includes("run.scan"), late.join());
    assert.ok(!window.excluded(after(limit - SHORT_JOB_MS)).includes("run.notice"));
    assert.deepEqual(window.claimUntil, after(limit - SHORT_JOB_MS));
  });

  it("lets a fix job begin another round exactly as long as the worker would claim one", () => {
    const limit = 5 * 60 * MIN;
    const window = open(limit);
    for (const [late, fits] of [
      [0, true],
      [1, false],
    ] as const) {
      const now = after(limit - fixer + late);
      assert.equal(window.fits("run.fixer", now), fits);
      assert.equal(window.excluded(now).includes("run.fixer"), !fits);
    }
    assert.equal(open(limit, new Set()).fits("run.fixer", startedAt), false, "not its work");
  });

  it("asks a worker for short jobs for two minutes only", () => {
    const short = new Set<JobNeed>();
    assert.throws(() => open(START_MARGIN_MS + SHORT_JOB_MS - 1, short), /at least 2m\./u);
    assert.deepEqual(open(START_MARGIN_MS + SHORT_JOB_MS, short).excluded(startedAt), []);
  });
});
