import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isHostError } from "../../../src/forge/types.js";
import { setup } from "./hostSetup.js";
import { HEAD, R, repo } from "./restFixtures.js";

const run = (id: number, extra: object = {}): object => ({
  ...{ id, check_suite_id: 500, head_sha: HEAD, head_branch: "topic", status: "completed" },
  ...{ conclusion: "failure", path: ".github/workflows/ci.yml", html_url: "https://f.example/r" },
  ...extra,
});
const job = (id: number, name: string, conclusion: string | null): object => ({
  ...{ id, name, conclusion },
});
const RUNS = `${R}/actions/runs?check_suite_id=500&per_page=100`;
const jobs = (id: number): string =>
  `${R}/actions/runs/${String(id)}/jobs?filter=latest&per_page=100`;
const log = (id: number): string => `${R}/actions/jobs/${String(id)}/logs`;

describe("GitHub Actions reads", () => {
  it("reads the logs of the failed jobs behind a check suite, and only reads", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", RUNS, { json: { total_count: 2, workflow_runs: [run(900), run(901)] } })
      .on("GET", jobs(901), {
        json: {
          total_count: 4,
          jobs: [
            ...[job(1, "lint", "success"), job(2, "build", "failure")],
            ...[job(3, "slow", "timed_out"), job(4, "later", null)],
          ],
        },
      })
      .on("GET", log(2), { text: "compiling\nerror: boom\n" })
      .on("GET", log(3), { text: "waiting\n" });
    assert.equal(
      await host.ci.failedLog(repo, "500", 1_000),
      "=== job build (2) ===\ncompiling\nerror: boom\n\n=== job slow (3) ===\nwaiting\n",
    );
    assert.deepEqual(transport.writes, []);
    const limits = transport.requests.map((request) => request.tailBytes);
    assert.ok(limits.slice(2).every((limit) => limit !== undefined && limit < 500));
  });

  it("starts a cut log at a line start and stays within the limit", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", RUNS, { json: { total_count: 1, workflow_runs: [run(900)] } })
      .on("GET", jobs(900), { json: { total_count: 1, jobs: [job(2, "build", "failure")] } });
    const whole = Array.from({ length: 200 }, (_, i) => `line number ${String(i)}`).join("\n");
    transport.on("GET", log(2), (request) => ({
      text: whole.slice(-(request.tailBytes ?? 0)),
      truncated: true,
    }));
    const text = await host.ci.failedLog(repo, "500", 300);
    assert.ok(Buffer.byteLength(text) <= 300);
    const lines = text.split("\n");
    assert.equal(lines.at(-1), "line number 199");
    assert.ok(
      lines.slice(2).every((line) => /^line number \d+$/u.test(line)),
      text,
    );
  });

  it("reads a few jobs of a large matrix and says how many are left out", async () => {
    const { transport, host } = setup();
    const many = Array.from({ length: 8 }, (_, i) => job(i + 1, `unit ${String(i)}`, "failure"));
    transport
      .on("GET", RUNS, { json: { total_count: 1, workflow_runs: [run(900)] } })
      .on("GET", jobs(900), { json: { total_count: 8, jobs: many } })
      .on("GET", /\/logs$/u, { text: "error\n" });
    const text = await host.ci.failedLog(repo, "500", 10_000);
    assert.match(text, /\[3 more failed jobs are not shown\]$/u);
    assert.equal(transport.calls.filter((call) => call.endsWith("/logs")).length, 5);
  });

  it("says which attempt a run is", async () => {
    const { transport, host } = setup();
    transport.on("GET", `${R}/actions/runs?head_sha=${HEAD}&per_page=100`, {
      json: { total_count: 2, workflow_runs: [run(900, { run_attempt: 2 }), run(901)] },
    });
    const found = await host.ci.list(repo, { headSha: HEAD });
    assert.deepEqual(
      found.map(({ attempt }) => attempt),
      [2, undefined],
    );
  });

  it("names the jobs that were broken off, from the steps and not from a log", async () => {
    const { transport, host } = setup();
    const withSteps = (
      id: number,
      name: string,
      conclusion: string,
      ...steps: string[]
    ): object => ({
      ...job(id, name, conclusion),
      steps: steps.map((step, i) => {
        const [status, ended] = step.split("/");
        return { name: `step ${String(i)}`, number: i + 1, status, conclusion: ended ?? null };
      }),
    });
    const ok = "completed/success";
    transport
      .on("GET", RUNS, { json: { total_count: 1, workflow_runs: [run(900)] } })
      .on("GET", jobs(900), {
        json: {
          total_count: 9,
          jobs: [
            withSteps(1, "lost", "failure", ok, "in_progress", "pending"),
            withSteps(2, "stopped", "failure", ok, "completed/cancelled", "completed/skipped"),
            withSteps(3, "red", "failure", ok, "completed/failure", "completed/skipped"),
            withSteps(4, "red and lost", "failure", "completed/failure", "in_progress"),
            withSteps(5, "cancelled", "cancelled", ok, "completed/cancelled"),
            withSteps(6, "late", "timed_out", ok, "completed/cancelled"),
            withSteps(7, "no steps", "failure"),
            withSteps(8, "twice", "failure", ok, "in_progress"),
            withSteps(9, "twice", "failure", ok, "completed/failure"),
          ],
        },
      });
    assert.deepEqual(await host.ci.brokenOff?.(repo, "500"), [
      { name: "lost", step: "unfinished" },
      { name: "stopped", step: "cancelled" },
    ]);
    assert.deepEqual(transport.writes, []);
    assert.ok(!transport.calls.some((call) => call.endsWith("/logs")));
  });

  it("does not guess about a job whose steps cannot be read", async () => {
    for (const steps of [undefined, null, "none", [{ name: "x", number: 1 }]]) {
      const { transport, host } = setup();
      const broken = { ...job(1, "unit", "failure"), ...(steps === undefined ? {} : { steps }) };
      transport
        .on("GET", RUNS, { json: { total_count: 1, workflow_runs: [run(900)] } })
        .on("GET", jobs(900), { json: { total_count: 1, jobs: [broken] } });
      await assert.rejects(async () => host.ci.brokenOff?.(repo, "500"));
    }
  });

  it("has no text for a suite without a workflow run, and refuses an id that is not one", async () => {
    const { transport, host } = setup();
    transport.on("GET", RUNS, { json: { total_count: 0, workflow_runs: [] } });
    assert.equal(await host.ci.failedLog(repo, "500", 1_000), "");
    await assert.rejects(host.ci.failedLog(repo, "../secrets", 1_000), (err) =>
      isHostError(err, "validation"),
    );
    assert.equal(transport.requests.length, 1);
  });

  it("lists runs under the id a check carries", async () => {
    const { transport, host } = setup();
    transport.on("GET", `${R}/actions/runs?head_sha=${HEAD}&per_page=100`, {
      json: { total_count: 2, workflow_runs: [run(900), run(901, { status: "queued" })] },
    });
    const listed = await host.ci.list(repo, { headSha: HEAD });
    assert.deepEqual(
      listed.map((item) => [item.id, item.key, item.status, item.conclusion]),
      [
        ["500", ".github/workflows/ci.yml", "completed", "failure"],
        ["500", ".github/workflows/ci.yml", "queued", undefined],
      ],
    );
    assert.deepEqual(await host.ci.list(repo, { headSha: HEAD, key: "other" }), []);
  });
});
