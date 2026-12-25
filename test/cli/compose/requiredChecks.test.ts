import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  failingChecksAt,
  failingQueueChecks,
  requiredChecksOf,
} from "../../../src/cli/compose/requiredChecks.js";
import type { CheckRun, CodeHost } from "../../../src/forge/types.js";
import { HostError } from "../../../src/forge/types.js";
import { minimal, widgets } from "../../config/fixtures.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const CI = "app:4242";
const repo = widgets(
  minimal({
    repos: { "octo-org/widgets": { checks: { required: [{ name: "unit", source: CI }] } } },
  }),
);
const pull = new FakeCodeHost().addPr({ slug: "octo-org/widgets" });
const HEAD = pull.headSha;
const run = (over: Partial<CheckRun> = {}): CheckRun => ({
  ...{ name: "unit", status: "completed", conclusion: "failure", headSha: HEAD, sourceId: CI },
  ...{ pipelineId: "77", url: "https://ci.example.test/77" },
  ...over,
});
const hostWith = (atCommit: () => Promise<CheckRun[]>) =>
  ({ checks: { atCommit } }) as unknown as Pick<CodeHost, "checks">;
const failing = (...runs: CheckRun[]) =>
  failingChecksAt(
    hostWith(() => Promise.resolve(runs)),
    repo,
    pull,
  );

describe("the required checks that fail at a head", () => {
  it("are those of the gate's verdict, with what names their log", async () => {
    const found = await failing(run(), run({ name: "optional" }));
    assert.deepEqual(found, [
      { name: "unit", pipelineId: "77", url: "https://ci.example.test/77" },
    ]);
    const verdict = requiredChecksOf(repo, HEAD, { ok: true, value: [run()] });
    assert.equal(verdict.verdict, "red");
  });

  it("are none while a check runs, never reported, or failed for another producer or commit", async () => {
    const running: CheckRun = { name: "unit", status: "in_progress", headSha: HEAD, sourceId: CI };
    for (const runs of [
      [],
      [running],
      [run({ conclusion: "success" })],
      [run({ sourceId: "app:5151" })],
      [run({ headSha: "e".repeat(40) })],
    ]) {
      assert.deepEqual(await failing(...runs), []);
    }
  });

  it("include one the forge's branch protection requires", async () => {
    const found = await failing(run({ name: "lint", required: true }));
    assert.deepEqual(
      found.map(({ name }) => name),
      ["lint"],
    );
  });

  it("are never an empty list when they cannot be read or judged", async () => {
    const error = new HostError("forbidden", "no access to checks");
    await assert.rejects(
      failingChecksAt(
        hostWith(() => Promise.reject(error)),
        repo,
        pull,
      ),
      error,
    );
    const headless = { ...pull, headSha: "" };
    await assert.rejects(
      failingChecksAt(
        hostWith(() => Promise.resolve([])),
        repo,
        headless,
      ),
      /could not be judged/u,
    );
  });
});

describe("the checks that failed on the commit of a merge queue", () => {
  const BATCH = "b".repeat(40);
  const at = (...runs: CheckRun[]) =>
    failingQueueChecks(
      hostWith(() => Promise.resolve(runs)),
      repo,
      pull.ref.repo,
      BATCH,
    );
  const batch = (over: Partial<CheckRun> = {}): CheckRun => run({ headSha: BATCH, ...over });
  const names = async (...runs: CheckRun[]) => (await at(...runs)).map(({ name }) => name);

  it("are the required ones where one of them failed", async () => {
    assert.deepEqual(await at(batch(), batch({ name: "optional" })), [
      { name: "unit", pipelineId: "77", url: "https://ci.example.test/77" },
    ]);
  });

  it("are all that failed or ran out of time where no required one did", async () => {
    const found = await names(
      batch({ conclusion: "success" }),
      batch({ name: "e2e", conclusion: "timed_out" }),
      batch({ name: "lint", conclusion: "cancelled" }),
      batch({ name: "docs" }),
    );
    assert.deepEqual(found, ["e2e", "docs"]);
  });

  it("do not include a cancelled one, required or not", async () => {
    assert.deepEqual(await names(batch({ conclusion: "cancelled" })), []);
  });

  it("are not known when nothing reported there", async () => {
    await assert.rejects(at(), /no check reported/u);
    await assert.rejects(at(run()), /no check reported/u, "a result for another commit");
  });
});
