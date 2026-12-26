import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { riskyHits } from "../../../src/cli/compose/riskyHits.js";
import { DEFAULT_PERMISSION_MATRIX } from "../../../src/authz/matrix.js";
import { NO_ROLE_SOURCES } from "../../../src/authz/roles.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import type { ScanInput } from "../../../src/pipeline/gate/inputs.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import { composeGate } from "../../../src/policy/compose.js";
import { riskyChangePredicate } from "../../../src/policy/rules.js";
import { minimal } from "../../config/fixtures.js";
import { BOT, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const MINUTE = 60_000;

/** A repository that asks for an approval when CI files change, and a pull request that changes one script. */
function scene(finds: ScanInput["outcome"]) {
  const h = createStageHarness({
    stages: { internal: "off", external: "off" },
    settings: {
      authz: {
        sources: {
          ...NO_ROLE_SOURCES,
          users: { contributor: [], maintainer: [MONA.id ?? ""], operator: [] },
          botIds: [BOT.id ?? ""],
        },
        matrix: DEFAULT_PERMISSION_MATRIX,
        edited: "ignore",
      },
    },
  });
  const pr = h.addOptedInPr();
  h.host.setFiles(pr.ref, [{ path: "tools/release.sh", status: "modified" }]);
  h.scripts = { stored: "pending", finds, found: finds === "blocked" ? ["tools/release.sh"] : [] };
  const slug = "octo-org/widgets";
  const risky_changes = [{ id: "ci", paths: [".github/**"], action: "require-approval" }];
  const repo = configFor(
    parseConfig(minimal({ repos: { [slug]: { security: { risky_changes } } } })),
    slug,
  );
  assert.ok(repo);
  h.composeRules = (facts) => {
    const bots = { ids: [BOT.id ?? ""], logins: [BOT.login] };
    const risky = riskyChangePredicate(riskyHits(repo.security, facts), bots, facts.head);
    const invariantIds = UNIVERSAL_PREDICATES.map(({ id }) => id);
    return {
      predicates: composeGate([...UNIVERSAL_PREDICATES, risky], [], { invariantIds }),
      advisories: () => [],
      notice: (notice) => notice,
    };
  };
  const key = h.threadKey(pr.ref);
  const queued = (kind: "run.scan" | "run.notice") =>
    h.store.list({ threadKey: key, states: ["queued"], kinds: [kind] });
  return {
    h,
    approve: () =>
      void h.host.addReview(pr.ref, { author: MONA, state: "approved", commit: pr.headSha }),
    queued,
    gate: async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge"]);
      const job = h.jobFor("run.merge", pr.ref, { headSha: pr.headSha });
      return (await h.run(job)).job.outcome?.reason;
    },
    scan: async () => {
      const job = (await queued("run.scan")).at(-1);
      assert.ok(job, "a scan is queued");
      h.clock.advance(Math.max(0, job.availableAt.getTime() - h.clock.now().getTime()));
      // Queued again under its own key, so that the harness can claim it.
      const { kind, threadKey, payload, dedupeKey } = job;
      const ran = await h.run({ kind, threadKey, payload, dedupeKey: dedupeKey ?? "" });
      return ran.job.outcome?.reason;
    },
    posts: () => h.host.callsTo("comments.post").map((call) => JSON.stringify(call)),
  };
}

describe("a rule about CI files and the scripts that CI calls", () => {
  it("asks for the scan, says nothing before its result, then asks once for an approval", async () => {
    const s = scene("blocked");
    assert.equal(await s.gate(), "ci-scripts-pending");
    assert.equal((await s.queued("run.scan")).length, 1);
    assert.deepEqual(s.posts(), []);
    assert.equal(await s.scan(), "scanned");
    assert.equal(await s.gate(), "risky-change-unapproved");
    assert.equal(await s.gate(), "risky-change-unapproved");
    const [post = "", ...others] = s.posts();
    assert.deepEqual(others, []);
    assert.match(post, /required by ci/u);
    assert.match(post, /Files for ci: `tools\/release\.sh`/u);
    s.approve();
    assert.equal(await s.gate(), "gate-pass");
  });

  it("lets a change pass that touches none of them", async () => {
    const s = scene("clean");
    await s.gate();
    await s.scan();
    assert.equal(await s.gate(), "gate-pass");
    assert.deepEqual(s.posts(), []);
  });

  it("asks for an approval when the scan failed for good, and only then", async () => {
    const s = scene("unreadable");
    for (const ends of ["scan-again", "scan-again", "scan-failed"]) {
      assert.equal(await s.gate(), "ci-scripts-pending");
      assert.deepEqual(s.posts(), []);
      assert.equal(await s.scan(), ends);
    }
    assert.equal(await s.gate(), "risky-change-unapproved");
    assert.match(s.posts()[0] ?? "", /could not tell whether the change touches what ci watches/u);
    assert.deepEqual(await s.queued("run.notice"), []);
  });

  it("needs no scan once somebody approved the commit", async () => {
    const s = scene("blocked");
    s.approve();
    assert.equal(await s.gate(), "gate-pass");
  });

  it("ends in one notice when nothing scans", async () => {
    const s = scene("blocked");
    await s.gate();
    s.h.clock.advance(61 * MINUTE);
    await s.gate();
    await s.gate();
    const notices = await s.queued("run.notice");
    assert.deepEqual(
      notices.map((job) => job.payload["reason"]),
      ["ci-scripts-pending-expired"],
    );
  });
});
