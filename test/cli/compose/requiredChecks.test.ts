import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  failingChecksAt,
  queueChecksAt,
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

  it("include one only the code host's rules name, as the gate does", async () => {
    const lint = run({ name: "lint" });
    const requiredFor = () => Promise.resolve({ checks: [{ name: "lint" }], unread: null });
    const checks = { atCommit: () => Promise.resolve([lint]), requiredFor };
    const host = { checks } as unknown as Pick<CodeHost, "checks">;
    const found = await failingChecksAt(host, repo, pull);
    assert.deepEqual(
      found.map(({ name }) => name),
      ["lint"],
    );
    const unasked = { ...repo, checks: { ...repo.checks, use_branch_protection: false } };
    assert.deepEqual(await failingChecksAt(host, unasked, pull), []);
    const limited = new HostError("rate_limited", "slow down");
    const later = { checks: { ...checks, requiredFor: () => Promise.reject(limited) } };
    await assert.rejects(failingChecksAt(later, repo, pull), limited);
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
    queueChecksAt(
      hostWith(() => Promise.resolve(runs)),
      repo,
      pull.ref.repo,
      BATCH,
      "main",
    );
  const batch = (over: Partial<CheckRun> = {}): CheckRun => run({ headSha: BATCH, ...over });
  const names = async (...runs: CheckRun[]) => (await at(...runs)).failed.map(({ name }) => name);

  it("are the required ones where one of them failed", async () => {
    assert.deepEqual(await at(batch(), batch({ name: "optional" })), {
      running: false,
      failed: [{ name: "unit", pipelineId: "77", url: "https://ci.example.test/77", sourceId: CI }],
      checks: [
        { name: "unit", state: "failed", sourceId: CI },
        { name: "optional", state: "failed", sourceId: CI },
      ],
    });
  });

  it("include what the host requires, and leave none out when its rules are not all known", async () => {
    const checks = [batch(), batch({ name: "e2e" }), batch({ name: "optional" })];
    const e2e = { name: "e2e", source: CI };
    const seen = async (requiredFor: () => Promise<unknown>) => {
      const atCommit = () => Promise.resolve(checks);
      const host = { checks: { atCommit, requiredFor } } as unknown as Pick<CodeHost, "checks">;
      const found = await queueChecksAt(host, repo, pull.ref.repo, BATCH, "main");
      return found.failed.map(({ name }) => name).sort();
    };
    const all = ["e2e", "optional", "unit"];
    const unread = { rules: [], mayBypass: null };
    assert.deepEqual(await seen(() => Promise.resolve({ checks: [e2e], unread: null })), [
      "e2e",
      "unit",
    ]);
    assert.deepEqual(await seen(() => Promise.resolve({ checks: [], unread })), all);
    assert.deepEqual(await seen(() => Promise.reject(new HostError("forbidden", "no"))), all);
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

  it("say whether one still runs, and name one that ran out of time", async () => {
    const running: CheckRun = { name: "e2e", status: "in_progress", headSha: BATCH };
    const seen = await at(batch({ conclusion: "timed_out" }), running);
    assert.deepEqual([seen.running, seen.failed[0]?.name], [true, "unit"]);
  });

  it("do not include a cancelled one, required or not", async () => {
    assert.deepEqual(await names(batch({ conclusion: "cancelled" })), []);
  });

  it("are not known when nothing reported there", async () => {
    await assert.rejects(at(), /no check reported/u);
    await assert.rejects(at(run()), /no check reported/u, "a result for another commit");
  });
});

describe("the branch whose workflow files say which checks count", () => {
  it("is the base when it is listed, and otherwise the default branch", async () => {
    const listed = { ...repo, merge: { ...repo.merge, base_branches: ["release/1"] } };
    const asked: unknown[] = [];
    const host = {
      checks: {
        atCommit: (_repo: unknown, sha: string, options: unknown) => {
          asked.push(options);
          return Promise.resolve([run({ headSha: sha })]);
        },
      },
    } as unknown as Pick<CodeHost, "checks">;
    for (const baseBranch of ["release/1", "Release/1", "feature/one"]) {
      await failingChecksAt(host, listed, { ...pull, baseBranch });
      await queueChecksAt(host, listed, pull.ref.repo, HEAD, baseBranch);
    }
    const own = { baseBranch: "release/1" };
    assert.deepEqual(asked, [own, own, {}, {}, {}, {}]);
  });
});
