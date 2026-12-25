import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { latestCheckRuns } from "../../../src/forge/github/checks.js";
import { HostError } from "../../../src/forge/types.js";
import { setup } from "./hostSetup.js";
import { BASE, HEAD, R, checkRunJson, page, pr, repo } from "./restFixtures.js";
import { data } from "./stubTransport.js";

const ACTIONS = { id: 15, slug: "github-actions" };
const CI = ".github/workflows/ci.yml";
const ADDED = ".github/workflows/added.yml";

const runs = (items: unknown[]): unknown => ({ total_count: items.length, check_runs: items });
const workflowRuns = (items: unknown[]): unknown => ({
  total_count: items.length,
  workflow_runs: items,
});

describe("GitHub checks: which run is current", () => {
  it("keeps a queued re-run over the older completed run it replaces", () => {
    const completed = checkRunJson({ id: 10 });
    const rerun = checkRunJson({
      id: 11,
      status: "queued",
      conclusion: null,
      started_at: null,
      completed_at: null,
    });
    assert.deepEqual(latestCheckRuns([completed, rerun]), [rerun]);
    assert.deepEqual(latestCheckRuns([rerun, completed]), [rerun]);
  });
});

describe("GitHub checks: workflow identity at a commit", () => {
  const two = [
    checkRunJson({ id: 1, name: "build", app: ACTIONS, check_suite: { id: 500 } }),
    checkRunJson({ id: 2, name: "build", app: ACTIONS, check_suite: { id: 501 } }),
    checkRunJson({ id: 3, name: "scan", check_suite: { id: 502 } }),
  ];

  it("binds an Actions check to its workflow file, keeping same-named jobs apart", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", /check-runs/u, { json: runs(two) })
      .on("GET", /statuses/u, { json: [] })
      .on("GET", `${R}/actions/runs?head_sha=${HEAD}&per_page=100`, {
        json: workflowRuns([
          { id: 900, check_suite_id: 500, run_attempt: 1, path: CI, head_sha: HEAD },
          { id: 901, check_suite_id: 500, run_attempt: 2, path: CI, head_sha: HEAD },
          { id: 902, check_suite_id: 501, run_attempt: 1, path: ADDED, head_sha: HEAD },
        ]),
      });
    const checks = await host.checks.atCommit(repo, HEAD);
    assert.deepEqual(
      checks.map((check) => [check.name, check.sourceId, check.workflowPath, check.runAttempt]),
      [
        ["build", `app:15:workflow:${CI}`, CI, 2],
        ["build", `app:15:workflow:${ADDED}`, ADDED, 1],
        ["scan", "app:11", undefined, undefined],
      ],
    );
  });

  it("withholds the source id of an Actions check whose workflow cannot be read", async () => {
    for (const failure of [
      new HostError("forbidden", "no access", 403),
      new HostError("not_found", "not found", 404),
    ]) {
      const { transport, host } = setup();
      transport
        .on("GET", /check-runs/u, { json: runs(two) })
        .on("GET", /statuses/u, { json: [] })
        .on("GET", /actions\/runs/u, failure);
      const checks = await host.checks.atCommit(repo, HEAD);
      assert.deepEqual(
        checks.map((check) => [check.name, check.sourceId]),
        [
          ["build", undefined],
          ["scan", "app:11"],
        ],
      );
    }
  });

  it("does not hide a failure to read workflow runs that might pass on retry", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", /check-runs/u, { json: runs(two) })
      .on("GET", /statuses/u, { json: [] })
      .on("GET", /actions\/runs/u, new HostError("transient", "bad gateway", 502));
    await assert.rejects(host.checks.atCommit(repo, HEAD), HostError);
  });
});

describe("GitHub checks: workflow identity at a pull request head", () => {
  const node = (id: number, path: string | null, extra: Record<string, unknown> = {}): unknown => ({
    __typename: "CheckRun",
    databaseId: id,
    name: "build",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: "2026-01-02T00:00:00Z",
    completedAt: "2026-01-02T00:01:00Z",
    permalink: null,
    isRequired: true,
    checkSuite: {
      databaseId: 500 + id,
      app: { databaseId: 15, slug: "github-actions" },
      workflowRun: path === null ? null : { runAttempt: 1, file: { path } },
    },
    ...extra,
  });
  const rollup = (nodes: unknown[]): ReturnType<typeof data> =>
    data({
      repository: {
        pullRequest: {
          headRefOid: HEAD,
          baseRefOid: BASE,
          commits: {
            nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: page(nodes) } } }],
          },
        },
      },
    });

  it("says whether each workflow file exists at the base commit", async () => {
    const { transport, host } = setup();
    const asked: unknown[] = [];
    transport
      .onGraphql("statusCheckRollup", () =>
        rollup([node(1, CI), node(2, ADDED), node(3, CI, { name: "lint" })]),
      )
      .onGraphql("object(expression", (variables) => {
        asked.push(variables["expression"]);
        const exists = variables["expression"] === `${BASE}:${CI}`;
        return data({ repository: { object: exists ? { __typename: "Blob" } : null } });
      });
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.deepEqual(
      checks.map((check) => [check.name, check.sourceId, check.workflowOnBase]),
      [
        ["build", `app:15:workflow:${CI}`, true],
        // Added by the pull request: it reports under the same job name but is not on the base.
        ["build", `app:15:workflow:${ADDED}`, false],
        ["lint", `app:15:workflow:${CI}`, true],
      ],
    );
    assert.deepEqual(asked, [`${BASE}:${CI}`, `${BASE}:${ADDED}`], "one lookup per workflow file");
  });

  it("never reports a workflow from elsewhere, or an unknown one, as present on the base", async () => {
    const { transport, host } = setup();
    transport.onGraphql("statusCheckRollup", () =>
      rollup([
        node(1, "octo-org/shared/.github/workflows/ci.yml@main"),
        node(2, null, { name: "odd" }),
      ]),
    );
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.equal(checks[0]?.workflowOnBase, false);
    assert.equal(checks[1]?.sourceId, undefined);
    assert.equal(checks[1]?.workflowOnBase, undefined);
  });

  it("keeps a queued re-run over the older completed run", async () => {
    const { transport, host } = setup();
    transport
      .onGraphql("statusCheckRollup", () =>
        rollup([
          node(8, CI, { status: "QUEUED", conclusion: null, startedAt: null, completedAt: null }),
          node(7, CI),
        ]),
      )
      .onGraphql("object(expression", () =>
        data({ repository: { object: { __typename: "Blob" } } }),
      );
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.deepEqual(
      checks.map((check) => check.status),
      ["queued"],
    );
  });
});
