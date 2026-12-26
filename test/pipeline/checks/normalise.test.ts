import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CheckState, RawCheck } from "../../../src/pipeline/checks/index.js";
import {
  latestPerCheck,
  normaliseCheck,
  normaliseChecks,
} from "../../../src/pipeline/checks/index.js";
import { HEAD, OTHER_HEAD } from "./fixtures.js";

it("keeps what the host says about a check that waits for a person, while it waits", () => {
  const raw = { name: "deploy", headSha: HEAD, awaitsPerson: true } as const;
  assert.equal(normaliseCheck({ ...raw, status: "queued" }, HEAD).awaitsPerson, true);
  assert.equal(normaliseCheck({ ...raw, status: "in_progress" }, HEAD).awaitsPerson, undefined);
  assert.equal(normaliseCheck({ ...raw, status: "queued" }, OTHER_HEAD).awaitsPerson, undefined);
});

describe("normaliseCheck", () => {
  const cases: readonly (readonly [
    raw: Omit<RawCheck, "name">,
    state: CheckState,
    detail?: string,
  ])[] = [
    [{ status: "queued" }, "pending"],
    [{ status: "in_progress" }, "running"],
    // A conclusion on an unfinished run is ignored.
    [{ status: "queued", conclusion: "success" }, "pending"],
    [{ status: "in_progress", conclusion: "success" }, "running"],
    [{ status: "completed", conclusion: "success" }, "success"],
    [{ status: "completed", conclusion: "failure" }, "failure"],
    [{ status: "completed", conclusion: "cancelled" }, "cancelled"],
    [{ status: "completed", conclusion: "skipped" }, "skipped"],
    [{ status: "completed", conclusion: "neutral" }, "neutral"],
    [{ status: "completed", conclusion: "timed_out" }, "timed-out"],
    [{ status: "completed", conclusion: "action_required" }, "failure", "action-required"],
    [{ status: "completed", conclusion: "unknown" }, "failure", "unknown-conclusion"],
    [{ status: "completed" }, "failure", "unknown-conclusion"],
    // A result for another commit is stale whatever it says.
    [{ status: "completed", conclusion: "success", headSha: OTHER_HEAD }, "stale"],
    [{ status: "completed", conclusion: "failure", headSha: OTHER_HEAD }, "stale"],
    [{ status: "in_progress", headSha: OTHER_HEAD }, "stale"],
    [{ status: "completed", conclusion: "success", headSha: HEAD }, "success"],
    // The head comparison is exact.
    [{ status: "completed", conclusion: "success", headSha: HEAD.toUpperCase() }, "stale"],
    [{ status: "completed", conclusion: "success", headSha: HEAD.slice(0, 7) }, "stale"],
  ];
  for (const [raw, state, detail] of cases) {
    it(`${JSON.stringify(raw)} is ${state}`, () => {
      const result = normaliseCheck({ name: "build", headSha: HEAD, ...raw }, HEAD);
      assert.equal(result.state, state);
      assert.equal(result.detail, detail);
      assert.equal(result.name, "build");
    });
  }

  it("carries the source, pipeline, link and completion time through", () => {
    const result = normaliseCheck(
      {
        name: "build",
        status: "completed",
        conclusion: "success",
        headSha: HEAD,
        source: "CI service",
        sourceId: "ci",
        pipelineId: "77",
        runAttempt: 2,
        url: "https://ci.example.com/runs/77",
        createdAt: "2026-01-02T03:00:00Z",
        startedAt: "2026-01-02T03:01:00Z",
        completedAt: "2026-01-02T03:04:05Z",
      },
      HEAD,
    );
    assert.deepEqual(result, {
      name: "build",
      state: "success",
      source: "CI service",
      sourceId: "ci",
      pipelineId: "77",
      runAttempt: 2,
      url: "https://ci.example.com/runs/77",
      since: "2026-01-02T03:00:00Z",
      completedAt: "2026-01-02T03:04:05Z",
    });
  });
});

describe("latestPerCheck", () => {
  const early = "2026-01-02T03:00:00Z";
  const late = "2026-01-02T04:00:00Z";

  it("keeps one result per name, sorted by name", () => {
    const result = latestPerCheck([
      { name: "test", sourceId: "ci", state: "success" },
      { name: "build", sourceId: "ci", state: "success" },
      { name: "Build", sourceId: "ci", state: "failure" },
    ]);
    assert.deepEqual(
      result.map((c) => [c.name, c.state]),
      [
        ["Build", "failure"],
        ["build", "success"],
        ["test", "success"],
      ],
    );
  });

  const pairs: readonly (readonly [
    title: string,
    a: { state: CheckState; completedAt?: string },
    b: { state: CheckState; completedAt?: string },
    expected: CheckState,
  ])[] = [
    [
      "the later success replaces the earlier failure",
      { state: "failure", completedAt: early },
      { state: "success", completedAt: late },
      "success",
    ],
    [
      "the later failure replaces the earlier success",
      { state: "success", completedAt: early },
      { state: "failure", completedAt: late },
      "failure",
    ],
    [
      "a re-run in progress beats a finished success",
      { state: "success", completedAt: late },
      { state: "running" },
      "running",
    ],
    [
      "a queued re-run beats a finished failure",
      { state: "failure", completedAt: late },
      { state: "pending" },
      "pending",
    ],
    ["no timestamps: the worse state wins", { state: "success" }, { state: "failure" }, "failure"],
    [
      "one timestamp missing: the worse state wins",
      { state: "success", completedAt: late },
      { state: "failure" },
      "failure",
    ],
    [
      "equal timestamps: the worse state wins",
      { state: "success", completedAt: late },
      { state: "cancelled", completedAt: late },
      "cancelled",
    ],
    [
      "an unparseable timestamp: the worse state wins",
      { state: "success", completedAt: "soon" },
      { state: "timed-out", completedAt: early },
      "timed-out",
    ],
    [
      "a stale result never displaces one for this head",
      { state: "stale" },
      { state: "success", completedAt: early },
      "success",
    ],
    [
      "a stale failure does not hide a success",
      { state: "success" },
      { state: "stale" },
      "success",
    ],
    ["two stale results stay stale", { state: "stale" }, { state: "stale" }, "stale"],
    ["running beats pending", { state: "pending" }, { state: "running" }, "running"],
  ];
  for (const [title, a, b, expected] of pairs) {
    it(`${title} (in either order)`, () => {
      const one = { name: "build", sourceId: "ci", ...a };
      const two = { name: "build", sourceId: "ci", ...b };
      assert.equal(latestPerCheck([one, two])[0]?.state, expected);
      assert.equal(latestPerCheck([two, one])[0]?.state, expected);
    });
  }

  it("a higher run attempt replaces a lower one, whatever either says", () => {
    const table: readonly (readonly [CheckState, CheckState])[] = [
      ["failure", "success"],
      ["success", "failure"],
      ["running", "success"],
      ["success", "pending"],
    ];
    for (const [older, newer] of table) {
      const one = { name: "build", sourceId: "ci", state: older, runAttempt: 1, completedAt: late };
      const two = {
        name: "build",
        sourceId: "ci",
        state: newer,
        runAttempt: 2,
        completedAt: early,
      };
      assert.equal(latestPerCheck([one, two])[0]?.state, newer);
      assert.equal(latestPerCheck([two, one])[0]?.state, newer);
    }
  });

  it("results from different sources never replace each other", () => {
    const result = latestPerCheck([
      { name: "build", state: "failure", sourceId: "ci", completedAt: early },
      { name: "build", state: "success", sourceId: "other-app", completedAt: late },
    ]);
    assert.deepEqual(
      result.map((c) => [c.sourceId ?? null, c.state]),
      [
        ["ci", "failure"],
        ["other-app", "success"],
      ],
    );
  });

  it("never collapses results that name no producer into one", () => {
    // Two systems, neither identified: a later success must not replace the failure.
    const result = latestPerCheck([
      { name: "build", state: "failure", completedAt: early },
      { name: "build", state: "success", completedAt: late },
      { name: "build", state: "success", runAttempt: 2 },
    ]);
    assert.deepEqual(result.map((c) => c.state).sort(), ["failure", "success", "success"]);
  });

  it("a result that names no commit is stale, whatever it says", () => {
    for (const raw of [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "build", status: "in_progress" },
      { name: "build", status: "queued" },
    ] as const) {
      assert.deepEqual(normaliseCheck(raw, HEAD), {
        name: "build",
        state: "stale",
        detail: "no-commit",
      });
    }
  });

  it("carries the producer id through", () => {
    const raw = { name: "build", status: "queued", headSha: HEAD, sourceId: "app-1" } as const;
    assert.equal(normaliseCheck(raw, HEAD).sourceId, "app-1");
  });

  it("uses the start time as the waiting time when no creation time is known", () => {
    const raw = { name: "build", status: "queued", headSha: HEAD, startedAt: early } as const;
    assert.equal(normaliseCheck(raw, HEAD).since, early);
    const bare = { name: "build", status: "queued", headSha: HEAD } as const;
    assert.equal(normaliseCheck(bare, HEAD).since, undefined);
  });

  it("normaliseChecks combines both steps", () => {
    const result = normaliseChecks(
      [
        {
          name: "build",
          sourceId: "ci",
          status: "completed",
          conclusion: "success",
          headSha: OTHER_HEAD,
        },
        {
          name: "build",
          sourceId: "ci",
          status: "completed",
          conclusion: "failure",
          headSha: HEAD,
        },
        { name: "lint", sourceId: "ci", status: "queued", headSha: HEAD },
      ],
      HEAD,
    );
    assert.deepEqual(
      result.map((c) => [c.name, c.state]),
      [
        ["build", "failure"],
        ["lint", "pending"],
      ],
    );
  });
});
