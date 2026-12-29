import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gateRules } from "../../../src/cli/compose/gateRules.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import { DEFAULT_PERMISSION_MATRIX } from "../../../src/authz/matrix.js";
import { NO_ROLE_SOURCES } from "../../../src/authz/roles.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import { minimal } from "../../config/fixtures.js";
import { BOT, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const SLUG = "octo-org/widgets";

/** A pull request by Hail's own account, with the rows that name its number. */
function scene(
  rows: (repoId: string) => readonly unknown[] | Error,
  internal: "off" | "required" = "off",
) {
  const h = createStageHarness({
    stages: { internal, external: "off" },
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
  const pr = h.addOptedInPr({ author: BOT });
  const byPullNumber = async (): Promise<never> => {
    const found = rows((await h.host.repo.stableId?.(pr.ref.repo)) ?? "");
    if (found instanceof Error) throw found;
    return found as never;
  };
  const begun = () => Promise.resolve([]);
  Object.assign(h.deps.agentStep, { planning: { items: { byPullNumber, begun } } });
  // The consent of such a pull request has tests of its own.
  Object.assign(h.stage, {
    readConsent: () =>
      Promise.resolve({ granted: true, authorTrusted: true, ownBuild: true, reason: "granted" }),
  });
  const repo = configFor(parseConfig(minimal({ repos: { [SLUG]: {} } })), SLUG);
  assert.ok(repo);
  h.composeRules = (facts) => {
    const bots = { ids: [BOT.id ?? ""], logins: [BOT.login] };
    const { required, advisories, notice } = gateRules(repo, facts, bots);
    return { predicates: [...UNIVERSAL_PREDICATES, ...required], advisories, notice };
  };
  const gate = async (): Promise<string | undefined> => {
    await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["run.merge"]);
    const job = h.jobFor("run.merge", pr.ref, { headSha: pr.headSha });
    return (await h.run(job)).job.outcome?.reason;
  };
  const posts = () => h.host.callsTo("comments.post").map((call) => JSON.stringify(call));
  return { h, pr, gate, posts };
}
const row = (repoId: string, kinds: readonly string[], state = "open") => ({
  ...{ repoId, state },
  resultFacts: { holds: kinds.map((kind) => ({ kind, text: "said" })) },
});

describe("what a build left open, at the gate", () => {
  it("asks a person once, and goes on with the approval of the commit", async () => {
    const s = scene((id) => [row("another", []), row(id, ["concern", "not-proven"])]);
    assert.equal(await s.gate(), "build-unproven");
    assert.equal(await s.gate(), "build-unproven");
    const [post = "", ...more] = s.posts();
    assert.deepEqual(more, []);
    assert.match(post, /No test could be shown that fails without the change/u);
    s.h.host.addReview(s.pr.ref, { author: MONA, state: "approved", commit: s.pr.headSha });
    assert.equal(await s.gate(), "gate-pass");
  });

  it("asks nobody while a review is still to come, which could change the commit", async () => {
    const s = scene((id) => [row(id, ["not-proven"])], "required");
    s.h.gateConfig = { ...s.h.gateConfig, internalReview: "required" };
    assert.equal(await s.gate(), "no-review-at-head");
    assert.deepEqual(s.posts(), []);
  });

  it("holds for a build that has ended, and for a record without its facts", async () => {
    const ended = scene((id) => [row(id, ["not-proven"], "stopped")]);
    assert.equal(await ended.gate(), "build-unproven");
    const bare = scene((id) => [{ repoId: id, state: "open", resultFacts: null }]);
    assert.equal(await bare.gate(), "build-unproven");
  });

  it("asks nothing when nothing is open or the build is of another repository", async () => {
    assert.equal(await scene((id) => [row(id, ["concern"])]).gate(), "gate-pass");
    assert.equal(await scene(() => [row("another", ["not-proven"])]).gate(), "gate-pass");
  });

  it("merges nothing while the record cannot be read", async () => {
    const s = scene(() => new Error("no answer"));
    assert.equal(await s.gate(), "build-proof-unread");
    assert.equal(s.h.host.callsTo("prs.merge").length, 0);
  });
});
