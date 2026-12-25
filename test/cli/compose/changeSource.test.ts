import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { changeSource, MEASURE_CHECKOUT_TTL_MS } from "../../../src/cli/compose/changeSource.js";
import type { CodeHost } from "../../../src/forge/types.js";
import { measurePullRequest } from "../../../src/pipeline/limits/measurePullRequest.js";
import { DEFAULT_SIZE_LIMITS } from "../../../src/pipeline/limits/sizeTypes.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { makeOrigin, makeTempRoot } from "../../workspace/support/harness.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import { makeHostRig } from "../../workspace/support/rig.js";
import type { HostRig } from "../../workspace/support/rig.js";

const lines = (count: number): string => "line\n".repeat(count);
const NOW = new Date("2026-03-01T00:00:00Z");

describe("changeSource", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit("main", { "package.json": "{}\n", "src/a.ts": lines(4) }, "seed");
    rig = await makeHostRig(root, origin, "work");
  });
  after(async () => {
    assert.deepEqual(rig.tracker.active(), [], "a measuring checkout was not released");
    assert.deepEqual(await readdir(path.join(rig.workRoot, "jobs")), []);
    await root.dispose();
  });

  /** A pull request of `files` on a real branch, and the measure of it over the real git code. */
  async function rigFor(branch: string, files: Record<string, string>) {
    await origin.branch(branch, "main");
    const headSha = await origin.commit(branch, files, "work");
    const fake = new FakeCodeHost();
    const pr = fake.addPr({ headBranch: branch, headSha, baseBranch: "main" });
    fake.setFiles(
      pr.ref,
      Object.keys(files).map((name) => ({ path: name, status: "modified" as const })),
    );
    const host: CodeHost = {
      ...fake,
      repo: { ...fake.repo, cloneUrl: () => origin.url, prHeadRefspec: () => null },
    };
    const source = changeSource({
      forges: { get: () => host, defaultForgeId: fake.forgeId },
      workspaces: rig.manager,
      hostGit: rig.host,
      git: root.git,
      clock: new FakeClock(NOW),
    });
    const threadKey = `${pr.ref.repo.slug}#${String(pr.ref.number)}`;
    const measure = () =>
      measurePullRequest(
        source,
        { threadKey, headSha, step: "review" },
        DEFAULT_SIZE_LIMITS,
        new MemoryLogger(),
      );
    return { measure };
  }

  it("measures a real change from the forge's list and the host's checkout", async () => {
    const { measure } = await rigFor("change", { "src/a.ts": lines(9), "yarn.lock": lines(50) });
    const reading = await measure();
    assert.ok("pr" in reading);
    assert.equal(reading.pr.changedLines, 5);
    assert.equal(reading.pr.files, 1);
    assert.equal(reading.pr.excludedLines, 50);
    assert.deepEqual(reading.pr.counted, [
      { path: "src/a.ts", changedLines: 5, linesBefore: 4, linesAfter: 9 },
    ]);
  });

  it("registers its checkout with an expiry, so the janitor can end one a crash left", async () => {
    const { measure } = await rigFor("expiry", { "src/b.ts": lines(1) });
    await measure();
    const rows = [...rig.tracker.records.values()].slice(-2);
    for (const row of rows) {
      assert.equal(row.owner.kind, "thread");
      assert.equal(row.expiresAt?.getTime(), NOW.getTime() + MEASURE_CHECKOUT_TTL_MS);
    }
  });

  it("a head the remote no longer has gives no figures", async () => {
    const { measure } = await rigFor("moved", { "src/c.ts": lines(1) });
    await origin.commit("moved", { "src/d.ts": lines(1) }, "pushed in between");
    await assert.rejects(measure(), { name: "HeadMovedError" });
  });
});
