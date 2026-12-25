import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GITHUB_TOKEN_PERMISSIONS } from "../../../src/forge/github/auth.js";
import { createGitHubCodeHost } from "../../../src/forge/github/host.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import { isHostError } from "../../../src/forge/types.js";
import { setup, tokens } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";
import { API, StubTransport } from "./stubTransport.js";

const RUNS = `${R}/actions/runs?check_suite_id=500&per_page=100`;

/** A host with one transport for reads, one for every other write and one for re-runs. */
function withReruns() {
  const [read, write, rerun] = [new StubTransport(), new StubTransport(), new StubTransport()];
  const host = createGitHubCodeHost({
    ...{ forgeId: "github", defaultForgeId: "github", tokens, apiUrl: API, pacer: UNPACED },
    ...{ webhookSecrets: ["invented-webhook-secret"], webUrl: "https://forge.example" },
    ...{ transport: write, readTransport: read, ciRerunTransport: rerun },
  });
  assert.ok(host.ciReruns);
  return { read, write, rerun, reruns: host.ciReruns };
}

describe("GitHub Actions re-runs", () => {
  it("are absent unless a credential for them is given", () => {
    assert.equal(setup().host.ciReruns, undefined);
  });

  it("start the newest run of the suite again, over their own credential only", async () => {
    const { read, write, rerun, reruns } = withReruns();
    read.on("GET", RUNS, { json: { total_count: 2, workflow_runs: [{ id: 901 }, { id: 900 }] } });
    rerun
      .on("POST", `${R}/actions/runs/901/rerun-failed-jobs`, { status: 201, json: {} })
      .on("POST", `${R}/actions/runs/901/rerun`, { status: 201, json: {} });
    await reruns.rerun(repo, "500", { failedOnly: true });
    await reruns.rerun(repo, "500");
    assert.equal(rerun.requests.length, 2);
    assert.ok(rerun.requests.every(({ method }) => method === "POST"));
    assert.equal(write.requests.length, 0);
  });

  it("send nothing for an id that is no suite, or a suite without a run", async () => {
    const { read, rerun, reruns } = withReruns();
    read.on("GET", RUNS, { json: { total_count: 0, workflow_runs: [] } });
    await assert.rejects(reruns.rerun(repo, "500"), (err) => isHostError(err, "not_found"));
    await assert.rejects(reruns.rerun(repo, "5/../6"), (err) => isHostError(err, "validation"));
    assert.equal(rerun.requests.length, 0);
  });

  it("are the only use of a token that may write to Actions", () => {
    const uses = Object.entries(GITHUB_TOKEN_PERMISSIONS)
      .filter(([, permissions]) => permissions["actions"] === "write")
      .map(([use]) => use);
    assert.deepEqual(uses, ["ci-rerun"]);
    const writes = Object.values(GITHUB_TOKEN_PERMISSIONS["ci-rerun"]).filter((v) => v === "write");
    assert.equal(writes.length, 1);
  });
});
