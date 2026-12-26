import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { latestCheckRuns } from "../../../src/forge/github/checks.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import { setup } from "./hostSetup.js";
import { BASE, HEAD, R, checkRunJson, page, pr, repo } from "./restFixtures.js";
import { data } from "./stubTransport.js";

const ACTIONS = { id: 15, slug: "github-actions" };
const CI = ".github/workflows/ci.yml";
const ADDED = ".github/workflows/added.yml";
/** The commit at which the head and the default branch parted. */
const PARTED = "e".repeat(40);
const COMPARE = `${R}/compare/${BASE}...${HEAD}?per_page=1`;

/**
 * Answers the blob comparison: `changed` lists the workflow files whose
 * content at the head differs from the base; `absent` those missing on the base.
 */
const blobs =
  (changed: string[] = [], absent: string[] = [], asked: unknown[] = []) =>
  (variables: Readonly<Record<string, unknown>>): ReturnType<typeof data> => {
    const path = String(variables["head"]).split(":").slice(1).join(":");
    asked.push([variables["head"], variables["base"]]);
    return data({
      repository: {
        head: { __typename: "Blob", oid: changed.includes(path) ? "1".repeat(40) : "2".repeat(40) },
        base: absent.includes(path) ? null : { __typename: "Blob", oid: "2".repeat(40) },
      },
    });
  };
const defaultHead = (): ReturnType<typeof data> =>
  data({ repository: { defaultBranchRef: { name: "main", target: { oid: BASE } } } });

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

it("GitHub checks: says when a run waits for its environment, and not of any other unfinished run", async () => {
  const { transport, host } = setup();
  const open = { conclusion: null, started_at: null, completed_at: null };
  const names = ["waiting", "queued", "in_progress"];
  transport
    .on("GET", /check-runs/u, {
      json: runs(names.map((status, id) => checkRunJson({ ...open, id, name: status, status }))),
    })
    .on("GET", /statuses/u, { json: [] })
    .on("GET", /actions\/runs/u, { json: workflowRuns([]) });
  const checks = await host.checks.atCommit(repo, HEAD);
  assert.deepEqual(
    checks.map(({ name, status, awaitsPerson }) => [name, status, awaitsPerson]),
    [
      ["waiting", "queued", true],
      ["queued", "queued", undefined],
      ["in_progress", "in_progress", undefined],
    ],
  );
});

describe("GitHub checks: workflow identity at a commit", () => {
  const two = [
    checkRunJson({ id: 1, name: "build", app: ACTIONS, check_suite: { id: 500 } }),
    checkRunJson({ id: 2, name: "build", app: ACTIONS, check_suite: { id: 501 } }),
    checkRunJson({ id: 3, name: "scan", check_suite: { id: 502 } }),
  ];

  it("binds an Actions check to its workflow file, keeping same-named jobs apart", async () => {
    const { transport, host } = setup();
    const asked: unknown[] = [];
    transport
      .on("GET", /check-runs/u, { json: runs(two) })
      .on("GET", /statuses/u, { json: [] })
      .on("GET", `${R}/actions/runs?head_sha=${HEAD}&per_page=100`, {
        json: workflowRuns([
          { id: 900, check_suite_id: 500, run_attempt: 1, path: CI, head_sha: HEAD },
          { id: 901, check_suite_id: 500, run_attempt: 2, path: CI, head_sha: HEAD },
          { id: 902, check_suite_id: 501, run_attempt: 1, path: ADDED, head_sha: HEAD },
        ]),
      })
      .on("GET", COMPARE, { json: { merge_base_commit: { sha: PARTED } } })
      .onGraphql("defaultBranchRef", defaultHead)
      .onGraphql("object(expression", blobs([], [ADDED], asked));
    const checks = await host.checks.atCommit(repo, HEAD);
    assert.deepEqual(
      checks.map((check) => [
        check.name,
        check.sourceId,
        check.workflowPath,
        check.runAttempt,
        check.workflowMatchesBase,
      ]),
      [
        ["build", `app:15:workflow:${CI}`, CI, 2, true],
        // A workflow the base does not have: reported, but bound to nothing.
        ["build", undefined, ADDED, 1, false],
        ["scan", "app:11", undefined, undefined, undefined],
      ],
    );
    // Without a base, the default branch's head is the comparison.
    assert.deepEqual(asked, [
      [`${HEAD}:${CI}`, `${BASE}:${CI}`],
      [`${HEAD}:${ADDED}`, `${BASE}:${ADDED}`],
      [`${HEAD}:${ADDED}`, `${PARTED}:${ADDED}`],
    ]);
  });

  it("compares with the branch the caller names, as it is now, and never falls back", async () => {
    const release = "d".repeat(40);
    const read = async (tip: string | null, changed: string[]) => {
      const { transport, host } = setup();
      const asked: unknown[] = [];
      const refs: unknown[] = [];
      transport
        .on("GET", /check-runs/u, { json: runs([two[0]]) })
        .on("GET", /statuses/u, { json: [] })
        .on("GET", /actions\/runs/u, {
          json: workflowRuns([{ id: 900, check_suite_id: 500, run_attempt: 1, path: CI }]),
        })
        .on("GET", /\/compare\//u, new HostError("not_found", "no common history", 404))
        .onGraphql("ref(qualifiedName", ({ ref }) => {
          refs.push(ref);
          return data({ repository: { ref: tip === null ? null : { target: { oid: tip } } } });
        })
        .onGraphql("object(expression", blobs(changed, [], asked));
      const checks = await host.checks.atCommit(repo, HEAD, { baseBranch: "release/1" });
      return { check: checks[0], asked, refs };
    };
    const withheldSourceId = `app:15:workflow:${CI}`;
    const same = await read(release, []);
    assert.equal(same.check?.sourceId, withheldSourceId);
    assert.deepEqual(same.refs, ["refs/heads/release/1"]);
    assert.deepEqual(same.asked, [[`${HEAD}:${CI}`, `${release}:${CI}`]]);

    const { check } = await read(release, [CI]);
    const other = { withheldSourceId, path: CI, branch: "release/1" };
    assert.deepEqual(check?.otherWorkflow, other, "the side is not known");
    assert.deepEqual([check?.workflowMatchesBase, check?.sourceId], [false, undefined]);

    await assert.rejects(read(null, []), (err) => isHostError(err, "not_found"));
  });

  it("says which side changed a workflow file that is not the default branch's", async () => {
    /** The blob of the file at the head, on the default branch and where the two parted. */
    const read = async (head: string, main: string | null, shared: string | null, path = CI) => {
      const at: Readonly<Record<string, string | null>> = {
        ...{ [HEAD]: head, [BASE]: main, [PARTED]: shared },
      };
      const blob = (expression: unknown): unknown => {
        const oid = at[String(expression).split(":")[0] ?? ""];
        return oid == null ? null : { __typename: "Blob", oid: oid.repeat(40) };
      };
      const { transport, host } = setup();
      transport
        .on("GET", /check-runs/u, { json: runs([two[0]]) })
        .on("GET", /statuses/u, { json: [] })
        .on("GET", /actions\/runs/u, {
          json: workflowRuns([{ id: 900, check_suite_id: 500, run_attempt: 1, path }]),
        })
        .on("GET", COMPARE, { json: { merge_base_commit: { sha: PARTED } } })
        .onGraphql("defaultBranchRef", defaultHead)
        .onGraphql("object(expression", ({ head: a, base: b }) =>
          data({ repository: { head: blob(a), base: blob(b) } }),
        );
      const [check] = await host.checks.atCommit(repo, HEAD);
      const compared = transport.calls.some((call) => call.includes("/compare/"));
      return { sourceId: check?.sourceId, other: check?.otherWorkflow, compared };
    };
    const other = { withheldSourceId: `app:15:workflow:${CI}`, path: CI, branch: "main" };
    for (const [head, main, shared, changedBy] of [
      ["1", "2", "1", "branch"],
      ["1", null, "1", "branch"],
      ["1", "2", "2", "head"],
      ["1", "2", "3", "head"],
      ["1", null, null, "head"],
    ] as const) {
      const found = await read(head, main, shared);
      assert.equal(found.sourceId, undefined, "it never counts, whoever changed the file");
      assert.deepEqual(found.other, { ...other, changedBy }, [head, main, shared].join());
    }
    const same = await read("2", "2", "1");
    assert.deepEqual([same.other, same.compared], [undefined, false], "nothing more is asked");
    assert.equal(same.sourceId, other.withheldSourceId);
    const elsewhere = await read("1", "2", "1", "octo-org/shared/.github/workflows/ci.yml@main");
    assert.deepEqual([elsewhere.sourceId, elsewhere.other], [undefined, undefined]);
  });

  it("reads again where the histories parted when that may work later", async () => {
    const { transport, host } = setup();
    const later = new HostError("transient", "bad gateway", 502);
    transport
      .on("GET", /check-runs/u, { json: runs([two[0]]) })
      .on("GET", /statuses/u, { json: [] })
      .on("GET", /actions\/runs/u, {
        json: workflowRuns([{ id: 900, check_suite_id: 500, run_attempt: 1, path: CI }]),
      })
      .on("GET", COMPARE, later)
      .onGraphql("defaultBranchRef", defaultHead)
      .onGraphql("object(expression", blobs([CI]));
    await assert.rejects(host.checks.atCommit(repo, HEAD), later);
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
      // No workflow is known, so nothing is compared.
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

  it("binds only checks whose workflow file is identical at the base commit", async () => {
    const { transport, host } = setup();
    const asked: unknown[] = [];
    const EDITED = ".github/workflows/edited.yml";
    transport
      .onGraphql("statusCheckRollup", () =>
        rollup([node(1, CI), node(2, ADDED), node(3, CI, { name: "lint" }), node(4, EDITED)]),
      )
      .on("GET", COMPARE, { json: { merge_base_commit: { sha: PARTED } } })
      .onGraphql("object(expression", blobs([EDITED], [ADDED], asked));
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.deepEqual(
      checks.map((check) => [check.name, check.sourceId, check.workflowMatchesBase]),
      [
        ["build", `app:15:workflow:${CI}`, true],
        // Added by the pull request: same job name, no such file on the base.
        ["build", undefined, false],
        ["lint", `app:15:workflow:${CI}`, true],
        // On the base, but edited by the pull request, whose copy is what ran.
        ["build", undefined, false],
      ],
    );
    assert.equal(asked.length, 5, "one comparison per workflow file, and one more for the cause");
    assert.deepEqual(asked[0], [`${HEAD}:${CI}`, `${BASE}:${CI}`]);
  });

  it("never binds a workflow from elsewhere or an unknown one", async () => {
    const { transport, host } = setup();
    transport.onGraphql("statusCheckRollup", () =>
      rollup([
        node(1, "octo-org/shared/.github/workflows/ci.yml@main"),
        node(2, null, { name: "odd" }),
      ]),
    );
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.equal(checks[0]?.workflowMatchesBase, false);
    assert.equal(checks[0]?.sourceId, undefined);
    assert.equal(checks[1]?.sourceId, undefined);
    assert.equal(checks[1]?.workflowMatchesBase, undefined);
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
      .onGraphql("object(expression", blobs());
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.deepEqual(
      checks.map((check) => check.status),
      ["queued"],
    );
  });

  it("says when a run waits for its environment", async () => {
    const { transport, host } = setup();
    const open = { conclusion: null, startedAt: null, completedAt: null };
    transport
      .onGraphql("statusCheckRollup", () => rollup([node(8, CI, { ...open, status: "WAITING" })]))
      .onGraphql("object(expression", blobs());
    const { checks } = await host.checks.atPullRequestHead(pr);
    assert.deepEqual([checks[0]?.status, checks[0]?.awaitsPerson], ["queued", true]);
  });
});

describe("GitHub check run annotations", () => {
  const url = `${R}/check-runs/7/annotations?per_page=100`;

  it("reads path, line, level and text, and calls a new level unknown", async () => {
    const { transport, host } = setup();
    const raw = { path: "a.ts", start_line: 3, end_line: 3, title: null, message: "boom" };
    transport.on("GET", url, {
      json: [
        { ...raw, annotation_level: "failure" },
        { ...raw, annotation_level: "severe", title: "t" },
      ],
    });
    assert.deepEqual(await host.checks.annotations(repo, "7"), [
      { path: "a.ts", line: 3, level: "failure", message: "boom" },
      { path: "a.ts", line: 3, level: "unknown", title: "t", message: "boom" },
    ]);
    assert.deepEqual(transport.writes, []);
  });

  it("refuses an id that is no number before a request is built", async () => {
    const { transport, host } = setup();
    await assert.rejects(host.checks.annotations(repo, "7/../8"));
    assert.equal(transport.requests.length, 0);
  });
});
