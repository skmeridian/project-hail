// How an external review that waits learns of an answer that no event reports.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { composeExternalReviewers } from "../../../src/cli/compose/externalReviewers.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { createStageHarness } from "../../pipeline/handlers/stageHarness.js";

const SLUG = "octo-org/widgets";
const MINUTE = 60_000;
/** How late the sweep of expired waits runs. */
const SWEEP = MINUTE / 2;

const CHECK: Raw = { type: "status-check", check: "deep-scan", source: "app:77" };
const PERSON: Raw = { type: "native-review", accounts: ["7007"] };
const SERVICE: Raw = {
  ...{ type: "comment-pattern", accounts: ["9001"], summon_comment: "/helper review" },
  ...{ approve_pattern: "^No issues found", commit_pattern: "^Commit ([0-9a-f]{7,40})" },
};

/** A pull request at the external step, with the reviewers as the configuration builds them. */
function scene(ingest: "polling" | "webhook", ...entries: readonly Raw[]) {
  const reviewers = Object.fromEntries(entries.map((entry, at) => [`r${String(at)}`, entry]));
  const base = minimal({
    reviewers,
    repos: { [SLUG]: { external_review: { reviewers: Object.keys(reviewers) } } },
  });
  const { main } = base["forges"] as { main: Raw };
  const polling = { webhook: { enabled: false }, polling: { enabled: true } };
  const config = parseConfig({
    ...base,
    forges: { main: ingest === "polling" ? { ...main, ...polling } : main },
  });
  const repo = configFor(config, SLUG);
  assert.ok(repo);
  const h = createStageHarness({ stages: { internal: "off", external: "required" } });
  h.setup = composeExternalReviewers(config, "PROMPT")(repo);
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const start = h.clock.now().getTime();
  const look = async (): Promise<string | undefined> => {
    const { job } = await h.run(h.jobFor("run.external-review", pr.ref, { headSha: pr.headSha }));
    return job.outcome?.reason;
  };
  const minutes = (): number => (h.clock.now().getTime() - start) / MINUTE;
  /** When the only wait ends, in minutes from the start. */
  const waitEnds = async (): Promise<number> => {
    const [wait, ...others] = await h.waits.list(key);
    assert.ok(wait?.expiresAt);
    assert.deepEqual(others, []);
    return (wait.expiresAt.getTime() - start) / MINUTE;
  };
  /** Lets the wait run out, and runs the one job that this queues. */
  const next = async (): Promise<string | undefined> => {
    h.clock.advance((await waitEnds()) * MINUTE - (h.clock.now().getTime() - start) + SWEEP);
    assert.equal((await h.waits.takeExpired(h.clock.now(), 10)).length, 1);
    const queued = await h.store.list({ states: ["queued"] });
    assert.deepEqual(
      queued.map((job) => job.kind),
      ["run.external-review"],
    );
    return look();
  };
  return { h, pr, key, look, next, minutes, waitEnds };
}

describe("an external review that waits for an answer without an event", () => {
  it("goes on within the hour when the check turns green after the wait began", async () => {
    const s = scene("polling", CHECK);
    assert.equal(await s.look(), "external-waiting");
    s.h.clock.advance(5 * MINUTE);
    s.h.host.setCheck(s.pr.ref.repo, s.pr.headSha, {
      ...{ name: "deep-scan", sourceId: "app:77", headSha: s.pr.headSha },
      ...{ status: "completed", conclusion: "success" },
    });
    assert.equal(await s.next(), "external-approved");
    assert.ok(s.minutes() <= 61, `seen after ${String(s.minutes())} minutes`);
    assert.deepEqual(await s.h.waits.list(s.key), []);
  });

  for (const [silence, looks] of [
    ["61m", 1],
    ["150m", 2],
  ] as const) {
    it(`without an answer in ${silence} it ends when it would have ended without a look, in one notice`, async () => {
      const ends: number[] = [];
      for (const ingest of ["webhook", "polling"] as const) {
        const s = scene(ingest, { ...CHECK, silence });
        let reason = await s.look();
        let waited = 0;
        while (reason === "external-waiting") {
          waited += 1;
          reason = await s.next();
        }
        assert.equal(waited, ingest === "webhook" ? 1 : 1 + looks);
        assert.equal(reason, "external-stalled");
        ends.push(s.minutes());
        const queued = await s.h.store.list({ states: ["queued"] });
        assert.deepEqual(
          queued.map((job) => job.kind),
          ["run.notice"],
        );
        assert.deepEqual(s.h.host.writes(), []);
      }
      assert.equal(ends[0], ends[1]);
    });
  }

  it("asks nobody again and spends no round, also beside a reviewer that is asked", async () => {
    const s = scene("polling", CHECK, { ...SERVICE, silence: "3h" });
    await s.look();
    const spent: string[] = [];
    const { steps } = s.h.agent;
    const spend = steps.spend.bind(steps);
    steps.spend = (step) => {
      spent.push(step.step);
      return spend(step);
    };
    assert.equal(s.h.host.writes().length, 1, "the service is asked once");
    assert.equal(await s.next(), "external-waiting");
    assert.equal(await s.next(), "external-waiting");
    assert.deepEqual([s.h.host.writes().length, spent], [1, []]);
  });

  it("an event in between leaves one wait, and the next look within an hour of it", async () => {
    const s = scene("polling", CHECK);
    await s.look();
    s.h.clock.advance(30 * MINUTE);
    await s.look();
    assert.ok((await s.waitEnds()) <= 90);
    assert.equal(await s.next(), "external-waiting");
  });

  it("looks only where polling misses the answer that is awaited", async () => {
    const day = 24 * 60;
    for (const [ingest, entries, ends] of [
      ["polling", [CHECK], 60],
      ["polling", [PERSON, CHECK], 60],
      ["polling", [PERSON], day],
      ["polling", [SERVICE], day],
      ["webhook", [CHECK], day],
    ] as const) {
      const s = scene(ingest, ...entries);
      await s.look();
      assert.equal(await s.waitEnds(), ends, `${ingest}: ${JSON.stringify(entries)}`);
    }
  });
});
