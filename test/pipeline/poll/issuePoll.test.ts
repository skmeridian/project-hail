import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createIssuePollTask,
  decideIssuePoll,
  readIssueList,
} from "../../../src/pipeline/poll/issuePoll.js";
import { known, unread } from "../../../src/forge/types.js";
import type { IssueSource } from "../../../src/forge/types/issueSource.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const listed = (number: number, updatedAt = "2026-12-29T12:00:00Z") => ({
  repoId: "1",
  number,
  title: "Invented issue",
  updatedAt,
  body: known(""),
  state: "open" as const,
  labels: known(["build"]),
});

describe("issue poll decisions", () => {
  it("asks for new, updated, and absent unfinished rows, without repeating a fresh row", () => {
    assert.deepEqual(
      decideIssuePoll({
        listed: [listed(1), listed(2)],
        listComplete: true,
        now: new Date("2026-12-29T12:10:00Z"),
        rows: [
          { issue: 1, state: "waiting", lastLook: new Date("2026-12-29T12:01:00Z"), active: false },
          { issue: 2, state: "ready", lastLook: new Date("2026-12-29T11:00:00Z"), active: false },
          { issue: 3, state: "question", lastLook: null, active: false },
          { issue: 4, state: "open", lastLook: null, active: false },
        ],
      }),
      [2, 3],
    );
  });

  it("does not stop rows from a cut off list and leaves active rows alone", () => {
    assert.deepEqual(
      decideIssuePoll({
        listed: [],
        rows: [
          { issue: 3, state: "waiting", lastLook: null, active: false },
          { issue: 4, state: "waiting", lastLook: null, active: true },
        ],
        listComplete: false,
        now: new Date(),
      }),
      [],
    );
  });

  it("keeps a renamed repository id on the issue identity and reports a cut off page as unread", async () => {
    let calls = 0;
    const source: IssueSource = {
      listOpen: (repo, query) => {
        calls += 1;
        assert.equal(repo.id, "stable-1");
        assert.equal(query.label, "build");
        return Promise.resolve({
          issues: [listed(calls)],
          next: calls === 1 ? known("2") : unread(),
        });
      },
      read: () => Promise.resolve({ kind: "absent" }),
    };
    const result = await readIssueList(
      source,
      { forgeId: "github", slug: "octo-org/renamed", id: "stable-1" },
      "build",
    );
    assert.equal(result.complete, false);
    assert.equal(result.issues.length, 2);
  });

  it("lets concurrent polls offer the same deduped look only once", async () => {
    const seen = new Set<string>();
    const source: IssueSource = {
      listOpen: () => Promise.resolve({ issues: [listed(9)], next: known(null) }),
      read: () => Promise.resolve({ kind: "absent" }),
    };
    const task = createIssuePollTask({
      repos: [{ ref: { forgeId: "github", slug: "octo-org/widgets" }, label: "build" }],
      stableId: () => Promise.resolve("stable-1"),
      source: () => source,
      db: {
        query: <Row>() => Promise.resolve({ rows: [] as Row[], rowCount: 0 }),
      },
      jobs: {
        ingest: (delivery, jobs) => {
          const job = jobs[0];
          const duplicate = job === undefined || seen.has(job.dedupeKey);
          if (job !== undefined) seen.add(job.dedupeKey);
          return Promise.resolve({ duplicate, deliveryId: delivery.deliveryId, jobs: [] });
        },
      },
      defaultForgeId: "github",
    });
    const ctx = {
      clock: new FakeClock(),
      signal: new AbortController().signal,
      log: new MemoryLogger(),
    };
    await Promise.all([task.run(ctx), task.run(ctx)]);
    assert.equal(seen.size, 1);
  });
});
