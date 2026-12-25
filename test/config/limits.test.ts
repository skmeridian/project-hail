import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { authorize, buildPermissionMatrix } from "../../src/authz/matrix.js";
import { toLoopLimits } from "../../src/cli/compose/limits.js";
import { parseConfig } from "../../src/config/parse.js";
import { DEFAULT_LOOP_LIMITS } from "../../src/pipeline/limits/loopTypes.js";
import { formatDuration } from "../../src/util/duration.js";
import { LIMIT_BOUNDS } from "../../src/util/limitBounds.js";
import type { LimitBoundKey } from "../../src/util/limitBounds.js";
import { assertIssue, minimal, widgets } from "./fixtures.js";
import type { Raw } from "./fixtures.js";

const withDefaults = (sections: Raw): Raw => {
  const base = minimal();
  return { ...base, defaults: { ...(base["defaults"] as Raw), ...sections } };
};
const limitsOf = (sections: Raw = {}) => toLoopLimits(widgets(withDefaults(sections)));

/** Where each numeric bound is written under `limits`, as a path of keys. */
const PATHS: Readonly<Record<Exclude<LimitBoundKey, "max_elapsed" | "park_timeout">, string[]>> = {
  "pr.max_changed_lines": ["pr", "max_changed_lines", "max"],
  "pr.max_files": ["pr", "max_files", "max"],
  "file.max_lines": ["file", "max_lines", "max"],
  "fix.max_changed_lines_per_round": ["fix", "max_changed_lines_per_round", "max"],
  "fix.max_growth.percent": ["fix", "max_growth", "percent"],
  "fix.max_growth.floor_lines": ["fix", "max_growth", "floor_lines"],
  "fix.max_growth.max_lines": ["fix", "max_growth", "max_lines"],
  "fix.max_rounds_per_head": ["fix", "max_rounds_per_head", "max"],
  "fix.max_rounds_per_pr": ["fix", "max_rounds_per_pr", "max"],
  "review.max_rounds_per_head": ["review", "max_rounds_per_head", "max"],
  "review.max_rounds_per_pr": ["review", "max_rounds_per_pr", "max"],
  "external.max_rounds_per_head": ["external", "max_rounds_per_head", "max"],
  "external.max_rounds_per_pr": ["external", "max_rounds_per_pr", "max"],
  "external.max_unanswered_per_head": ["external", "max_unanswered_per_head", "max"],
  "external.max_unanswered_per_pr": ["external", "max_unanswered_per_pr", "max"],
  "update.max_attempts_per_file": ["update", "max_attempts_per_file", "max"],
  "update.max_rounds_per_pr": ["update", "max_rounds_per_pr", "max"],
  "no_progress.max_repeated_findings": ["no_progress", "max_repeated_findings"],
  "no_progress.stalled_rounds": ["no_progress", "stalled_rounds"],
  "no_progress.flip_flop_rounds": ["no_progress", "flip_flop_rounds"],
};
const nest = (path: readonly string[], value: unknown): Raw =>
  path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Raw;

describe("limits configuration", () => {
  it("with nothing configured maps to the governor's own defaults", () => {
    assert.deepEqual(limitsOf(), DEFAULT_LOOP_LIMITS);
  });

  for (const [key, path] of Object.entries(PATHS)) {
    const { ceiling } = LIMIT_BOUNDS[key as LimitBoundKey];
    it(`limits.${path.join(".")} accepts its ceiling and refuses zero, more, and a fraction`, () => {
      assert.ok(parseConfig(withDefaults({ limits: nest(path, ceiling) })));
      assert.ok(parseConfig(withDefaults({ limits: nest(path, 1) })));
      const at = `defaults.limits.${path.join(".")}`;
      assertIssue(withDefaults({ limits: nest(path, ceiling + 1) }), at, /hard ceiling/u);
      for (const bad of [0, -1, 1.5, "unbounded", null]) {
        assertIssue(withDefaults({ limits: nest(path, bad) }), at, /./u);
      }
    });
  }

  it("bounds the two durations by their ceilings", () => {
    assert.equal(
      limitsOf({ limits: { max_elapsed: { max: "30d" } } }).maxElapsedMs.max,
      30 * 86_400_000,
    );
    assertIssue(
      withDefaults({ limits: { max_elapsed: { max: "31d" } } }),
      "defaults.limits.max_elapsed.max",
      /at most 30d/u,
    );
    assertIssue(
      withDefaults({ limits: { park_timeout: "31d" } }),
      "defaults.limits.park_timeout",
      /at most 30d/u,
    );
    assertIssue(
      withDefaults({ limits: { park_timeout: "0d" } }),
      "defaults.limits.park_timeout",
      /./u,
    );
    assert.equal(formatDuration(LIMIT_BOUNDS.max_elapsed.default), "12h");
    assert.equal(formatDuration(LIMIT_BOUNDS.park_timeout.default), "7d");
  });

  it("a loop bound cannot be set to warn; a size limit can", () => {
    assertIssue(
      withDefaults({ limits: { fix: { max_rounds_per_pr: { action: "warn" } } } }),
      "defaults.limits.fix.max_rounds_per_pr.action",
      /./u,
    );
    assertIssue(
      withDefaults({ limits: { no_progress: { action: "warn" } } }),
      "defaults.limits.no_progress.action",
      /./u,
    );
    assert.equal(
      limitsOf({ limits: { pr: { max_files: { action: "warn" } } } }).size.pr.maxFiles.action,
      "warn",
    );
    assertIssue(
      withDefaults({ limits: { pr: { max_filez: {} } } }),
      "defaults.limits.pr.max_filez",
      /unknown key/u,
    );
  });

  it("maps every configured value, per repository", () => {
    const raw = minimal({
      repos: {
        "octo-org/widgets": {
          commands: { extend: "hail:more" },
          limits: {
            excluded_paths: ["gen/**"],
            lockfiles: [{ lockfile: "deps.lock", manifests: ["deps.toml"] }],
            pr: { max_changed_lines: { max: 800, action: "park" } },
            fix: { max_growth: { percent: 20, floor_lines: 50 }, max_rounds_per_head: { max: 1 } },
            external: { max_rounds_per_pr: { max: 4, action: "park" } },
            max_elapsed: { max: "12h", action: "stop" },
            no_progress: { stalled_rounds: 5, action: "stop" },
            park_timeout: "3d",
          },
        },
      },
    });
    const mapped = toLoopLimits(widgets(raw));
    assert.deepEqual(mapped.size.excludedPaths, ["gen/**"]);
    assert.deepEqual(mapped.size.lockfiles, [{ lockfile: "deps.lock", manifests: ["deps.toml"] }]);
    assert.deepEqual(mapped.size.pr.maxChangedLines, { max: 800, action: "park" });
    assert.deepEqual(mapped.size.fix.maxGrowth, {
      ...{ percent: 20, floorLines: 50, maxLines: 500, action: "stop" },
    });
    assert.deepEqual(mapped.rounds.fix.perHead, { max: 1, action: "stop" });
    assert.deepEqual(mapped.rounds.external.perPr, { max: 4, action: "park" });
    assert.deepEqual(mapped.maxElapsedMs, { max: 12 * 3_600_000, action: "stop" });
    assert.equal(mapped.noProgress.stalledRounds, 5);
    assert.equal(mapped.noProgress.action, "stop");
    assert.equal(mapped.parkTimeoutMs, 3 * 86_400_000);
    assert.equal(mapped.extendCommand, "hail:more");
  });

  it("the older keys still load and can only tighten", () => {
    const old = limitsOf({
      review: { max_rounds: 4, max_repeated_findings: 1 },
      fix: { max_changed_lines: 120 },
    });
    assert.equal(old.rounds.review.perPr.max, 4);
    assert.equal(old.noProgress.maxRepeatedFindings, 1);
    assert.equal(old.size.fix.maxChangedLinesPerRound.max, 120);
    const looser = limitsOf({
      review: { max_rounds: 30 },
      limits: { review: { max_rounds_per_pr: { max: 3 } } },
    });
    assert.equal(looser.rounds.review.perPr.max, 3);
    assertIssue(
      withDefaults({ review: { max_rounds: 41 } }),
      "defaults.review.max_rounds",
      /hard ceiling/u,
    );
    assertIssue(
      withDefaults({ fix: { max_changed_lines: 0 } }),
      "defaults.fix.max_changed_lines",
      /./u,
    );
  });

  it("extend is a maintainer action that cannot be opened to contributors", () => {
    const { matrix } = buildPermissionMatrix({});
    assert.equal(authorize("extend", "maintainer", matrix).allowed, true);
    assert.equal(authorize("extend", "contributor", matrix).allowed, false);
    assert.equal(authorize("extend", "none", matrix).allowed, false);
    assert.notDeepEqual(buildPermissionMatrix({ extend: "contributor" }).problems, []);
    assert.deepEqual(buildPermissionMatrix({ extend: "operator" }).problems, []);
    assertIssue(
      withDefaults({ authz: { permissions: { extend: "contributor" } } }),
      "defaults.authz.permissions.extend",
      /./u,
    );
    assert.equal(widgets(minimal()).commands.extend, "bot:extend");
  });

  it("the defaults fit each other: every fix a pull request may have can still be reviewed", () => {
    const { fix, review, external, pr } = widgets(minimal()).limits;
    assert.deepEqual(fix.max_rounds_per_pr, { max: 8, action: "park" });
    assert.deepEqual(review.max_rounds_per_pr, { max: 10, action: "park" });
    assert.deepEqual(external.max_rounds_per_pr, { max: 8, action: "park" });
    assert.deepEqual(pr.max_changed_lines, { max: 1000, action: "stop" });
    // The first review finds the problems, and each fix is reviewed once.
    assert.ok(review.max_rounds_per_pr.max >= fix.max_rounds_per_pr.max + 1);
  });

  it("docs/limits.md lists every limit with its default and its hard ceiling", () => {
    const doc = readFileSync(new URL("../../docs/limits.md", import.meta.url), "utf8");
    const show = (key: string, value: number): string =>
      key === "max_elapsed" || key === "park_timeout" ? formatDuration(value) : String(value);
    for (const [key, bound] of Object.entries(LIMIT_BOUNDS)) {
      const row = doc.split(/\r?\n/u).find((line) => line.startsWith(`| \`${key}`));
      assert.ok(row !== undefined, `docs/limits.md has no row for ${key}`);
      const cells = row.split("|").map((cell) => cell.trim().replaceAll("`", ""));
      assert.equal(cells[2], show(key, bound.default), `${key}: default`);
      assert.equal(cells[3], show(key, bound.ceiling), `${key}: ceiling`);
    }
  });
});
