import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { jsonOf, workerOf } from "../../src/cli/commands/status.js";
import { issueJsonOf } from "../../src/cli/commands/statusIssues.js";
import { issueStatusOf } from "../../src/core/issueStatus.js";
import type { IssueFacts } from "../../src/core/issueStatus.js";
import { STATUS_STATES, statusOf } from "../../src/core/status.js";
import type { StatusFacts } from "../../src/core/status.js";

const NOW = new Date("2031-03-04T12:00:00Z");
const HEAD = "2b".repeat(20);
const FACTS: StatusFacts = {
  ...{ threadKey: "octo-org/widgets#12", repo: "octo-org/widgets", number: 12, head: HEAD },
  ...{ closedAt: null, shadow: false, optedInAt: NOW, job: null, agent: null, wait: null },
  stop: {
    ...{ reason: "size-limit", at: NOW },
    ...{ retryLimit: null, retryAtCeiling: false, extendedAt: null },
  },
  gate: { head: HEAD, at: NOW, reasons: ["conflict"] },
  ...{
    decision: null,
    lastJob: null,
    holds: null,
    off: null,
    done: [],
    polled: null,
    workerRunning: false,
  },
  reviews: [{ source: "internal", verdict: "pass", head: HEAD, at: NOW }],
};

const ISSUE: IssueFacts = {
  ...{
    forge: "main",
    repoId: "4711",
    repo: "octo-org/widgets",
    issue: 12,
    place: 3,
    order: { kind: "position", position: 2 },
    state: "waiting",
    reason: null,
    optedAt: NOW,
  },
  ...{ updatedAt: NOW, nextTryAt: null, questionAt: null, planNumber: 0, pullNumber: null },
  ...{ parentIssue: null, part: null, parts: [], waitsFor: null, attempts: 0, round: 1 },
  ...{ held: false, job: null, agent: null },
  hasBuildResult: false,
};

describe("skills/hail-status", () => {
  it("has the form that assistants read", async () => {
    const text = await readFile(
      new URL("../../skills/hail-status/SKILL.md", import.meta.url),
      "utf8",
    );
    const [, head = ""] = text.split(/^---\r?$/mu);
    assert.match(head, /^name: hail-status\r?$/mu);
    const description = /^description: (.+)$/mu.exec(head)?.[1] ?? "";
    assert.ok(description.length > 100 && description.length <= 1024);
    assert.doesNotMatch(description, /: |^["'[{]/u, "plain YAML");
  });

  it("names only fields, values and states that an answer has", async () => {
    const text = await readFile(
      new URL("../../skills/hail-status/SKILL.md", import.meta.url),
      "utf8",
    );
    const answer = JSON.stringify(jsonOf({ facts: FACTS, status: statusOf(FACTS, NOW) }));
    const list = [
      "total",
      "shown",
      "counts",
      "worker",
      "readAt",
      "access",
      "full",
      "nobody",
      "offForLong",
      "issues",
      "issueTotal",
      "issueCounts",
    ];
    const worker = workerOf({
      ...{
        readAt: NOW,
        entries: [],
        total: 0,
        counts: new Map(),
        issues: [],
        issueTotal: 0,
        issueCounts: new Map(),
        work: new Map(),
        health: null,
      },
      workers: { running: 0, withAgent: false, lastSign: NOW, stoppedCleanly: true, versions: [] },
    });
    const issue = issueJsonOf({ facts: ISSUE, status: issueStatusOf(ISSUE, NOW) });
    const values = [...Object.keys(worker), worker.state, "assumption", "shadow", "false", "null"];
    const known = [...answer.matchAll(/"(\w+)":/gu)].map(([, key = ""]) => key);
    const named = [...text.matchAll(/`([a-zA-Z-]+)(?:: ([a-z]+))?`/gu)].flatMap(([, a = "", b]) =>
      b === undefined ? [a] : [a, b],
    );
    const all = new Set<string>([
      ...known,
      ...Object.keys(issue),
      ...list,
      ...values,
      ...STATUS_STATES,
      "hail",
    ]);
    assert.deepEqual(
      named.filter((name) => !all.has(name)),
      [],
    );
  });
});
