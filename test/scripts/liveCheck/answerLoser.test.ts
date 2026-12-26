import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createAnswerLoser } from "../../../scripts/live-check/answerLoser.js";
import type { ReadsAfter } from "../../../scripts/live-check/answerLoser.js";
import { createMergeRow } from "../../../scripts/live-check/leaving.js";
import { createGitHubCodeHost } from "../../../src/forge/github/host.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import { FetchTransport } from "../../../src/forge/transport.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { SteppingClock } from "../../forge/stubFetch.js";
import { tokens } from "../../forge/github/hostSetup.js";
import { pullJson } from "../../forge/github/restFixtures.js";

const PR = { repo: { forgeId: "main", slug: "octo-org/widgets-testbed" }, number: 5 };
const [HEAD, MERGED] = ["a".repeat(40), "c".repeat(40)];

/** The GitHub adapter over a scripted GitHub that takes every merge, unless it `refuses`. */
function setup(refuses = false) {
  let merged = false;
  const sent: string[] = [];
  const github: FetchFn = (url, init) => {
    const { pathname } = new URL(url);
    sent.push(`${init.method} ${pathname}`);
    const isMerge = pathname.endsWith("/merge");
    if (isMerge && !refuses) merged = true;
    const pull = pullJson({
      number: 5,
      ...(merged
        ? { state: "closed", merged, merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: MERGED }
        : {}),
    });
    const body = isMerge ? { merged: true, sha: MERGED } : pull;
    return Promise.resolve({
      status: isMerge && refuses ? 403 : 200,
      headers: {
        forEach: (callback) => {
          callback("application/json", "content-type");
        },
      },
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  };
  const loser = createAnswerLoser(github);
  const transport = new FetchTransport({
    baseUrl: "https://api.github.com",
    ...{ fetch: loser.fetch, clock: new SteppingClock(), tokens },
  });
  const host = createGitHubCodeHost({
    ...{ forgeId: "main", defaultForgeId: "main", transport, tokens, pacer: UNPACED },
    webhookSecrets: ["invented-webhook-secret"],
  });
  const merge = (reads: ReadsAfter) => {
    loser.start(reads);
    return host.prs.merge(PR, { method: "merge", expectedHead: HEAD });
  };
  const merges = () => sent.filter((line) => line.startsWith("PUT")).length;
  return { loser, merge, merges, isMerged: () => merged };
}

describe("live check: a merge whose answer is lost", () => {
  it("ends as merged when the adapter can read afterwards", async () => {
    const { loser, merge, merges } = setup();
    assert.deepEqual(await merge("work"), { mergeCommit: MERGED });
    assert.equal(loser.end(), 1);
    assert.equal(merges(), 1);
  });

  it("ends as unknown when the reads fail too, though it was merged", async () => {
    const { loser, merge, isMerged } = setup();
    await assert.rejects(merge("fail"), { kind: "transient" });
    assert.equal(loser.end(), 1);
    assert.equal(isMerged(), true);
  });

  for (const reads of ["work", "fail"] as const) {
    it(`is on record as sent, and only once it leaves (reads ${reads})`, async () => {
      const { loser, merge, merges } = setup();
      const row = createMergeRow();
      assert.equal(await row.stop(() => merge(reads)), "stopped unsent once");
      assert.equal(merges(), 0, "the last check comes before the request");
      const sent = row.send(() => merge(reads));
      if (reads === "work") await sent;
      else await assert.rejects(sent, { kind: "transient" });
      assert.equal(await row.says(), "on record as sent");
      assert.equal(loser.end(), 1);
    });
  }

  it("is NOT on record when the adapter asks nobody before it sends", async () => {
    const row = createMergeRow();
    const silent = (): Promise<string> => Promise.resolve("sent without a question");
    assert.equal(await row.stop(silent), "NOT stopped unsent once");
    await row.send(silent);
    assert.equal(await row.says(), "NOT on record as sent");
  });

  it("does not hide a refusal", async () => {
    const { merge } = setup(true);
    await assert.rejects(merge("fail"), { kind: "forbidden" });
  });

  it("sends no second merge, counts it, and lets everything through afterwards", async () => {
    const { loser, merge, merges } = setup();
    await merge("work");
    const again = { method: "PUT", headers: {} } as Parameters<FetchFn>[1];
    const url = "https://api.github.com/repos/octo-org/widgets-testbed/pulls/5/merge";
    await assert.rejects(loser.fetch(url, again), TypeError);
    assert.equal(loser.end(), 2);
    assert.equal(merges(), 1);
    assert.equal((await loser.fetch(url, again)).status, 200);
  });
});
