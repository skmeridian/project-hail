import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { snapshotOf } from "../../src/core/statusSnapshot.js";
import type { StatusFacts } from "../../src/core/status.js";
import type { StatusList } from "../../src/core/statusRead.js";
import { statusOf } from "../../src/core/status.js";
import { issueStatusOf } from "../../src/core/issueStatus.js";
import { ISSUE_STATUS_STATES } from "../../src/core/issueStatus.js";
import { STATUS_STATES } from "../../src/core/status.js";
import { statusPage } from "../../src/web/statusPage.js";
import { parseEnvelope } from "../../src/web/wire.js";
import { jsonOf, workerOf } from "../../src/cli/commands/status.js";
import { issueJsonOf } from "../../src/cli/commands/statusIssues.js";

const now = new Date("2031-03-04T12:00:00Z");
const prFacts = {
  threadKey: "octo-org/widgets#12",
  repo: "octo-org/widgets",
  number: 12,
  head: null,
  closedAt: null,
  shadow: false,
  optedInAt: now,
  path: [
    { step: "opted-in", at: now },
    { step: "review-passed", at: new Date(now.getTime() + 1) },
    { step: "changes-requested", at: new Date(now.getTime() + 2) },
    { step: "merged", at: new Date(now.getTime() + 3) },
    { step: "closed", at: new Date(now.getTime() + 4) },
  ],
  job: null,
  agent: null,
  wait: null,
  stop: null,
  gate: null,
  decision: null,
  lastJob: null,
  holds: null,
  off: null,
  reviews: [],
  done: [],
  polled: null,
  workerRunning: null,
} as const;
const issueFacts = {
  forge: "github",
  repoId: "4711",
  repo: "octo-org/widgets",
  issue: 13,
  hasBuildResult: false,
  state: "question",
  reason: "build-question",
  optedAt: now,
  updatedAt: now,
  nextTryAt: null,
  questionAt: now,
  path: [
    { step: "planned", at: new Date(now.getTime() - 1_000) },
    { step: "opted-in", at: now },
    { step: "built", at: now },
  ],
  planNumber: 1,
  pullNumber: null,
  parentIssue: null,
  part: null,
  parts: [],
  waitsFor: null,
  attempts: 0,
  round: 1,
  held: false,
  job: null,
  agent: null,
} as const;
function list(): StatusList {
  const pr = { facts: prFacts, status: statusOf(prFacts, now) };
  const issue = { facts: issueFacts, status: issueStatusOf(issueFacts, now) };
  return {
    readAt: now,
    entries: [pr],
    total: 9,
    counts: new Map([[pr.status.state, 9]]),
    workers: {
      running: 0,
      withAgent: false,
      lastSign: null,
      stoppedCleanly: false,
      versions: ["private-version"],
    },
    issues: [issue],
    issueTotal: 8,
    issueCounts: new Map([[issue.status.state, 8]]),
    work: new Map(),
    health: null,
  };
}

describe("status snapshot", () => {
  it("maps every pull request and issue state without changing the CLI answer fields", () => {
    const source = list();
    const prBase = source.entries[0];
    const issueBase = source.issues[0];
    assert.ok(prBase);
    assert.ok(issueBase);
    const pullRequests = STATUS_STATES.map((state) => ({
      facts: prBase.facts,
      status: {
        ...prBase.status,
        state,
        who: "operator" as const,
        cause: `Sentence for ${state}.`,
        command: `bot:${state}`,
      },
    }));
    const issues = ISSUE_STATUS_STATES.map((state) => ({
      facts: issueBase.facts,
      status: {
        ...issueBase.status,
        state,
        who: "maintainer" as const,
        cause: `Sentence for ${state}.`,
        command: `bot:${state}`,
      },
    }));
    const result = snapshotOf(
      {
        ...source,
        entries: pullRequests,
        total: pullRequests.length,
        issues,
        issueTotal: issues.length,
      },
      { everySeconds: 30 },
    );
    const parsedWire = parseEnvelope(
      JSON.stringify({
        schema: 1,
        readAt: result.readAt,
        everySeconds: result.everySeconds,
        views: [{ readers: ["123"], snapshot: result }],
      }),
    );
    assert.equal(parsedWire.ok, true, JSON.stringify(parsedWire));
    for (const [index, state] of STATUS_STATES.entries()) {
      const output = result.pullRequests.entries[index];
      const commandLine = jsonOf(pullRequests[index] ?? prBase);
      assert.ok(output);
      assert.equal(commandLine["state"], state);
      assert.deepEqual(
        [output.state, output.who, output.cause, output.command],
        [
          commandLine["state"],
          commandLine["whoActs"],
          commandLine["cause"],
          commandLine["command"] ?? null,
        ],
      );
    }
    for (const [index, state] of ISSUE_STATUS_STATES.entries()) {
      const output = result.issues.entries[index];
      const commandLine = issueJsonOf(issues[index] ?? issueBase);
      assert.ok(output);
      assert.equal(commandLine["state"], state);
      assert.deepEqual(
        [output.state, output.who, output.cause, output.command],
        [
          commandLine["state"],
          commandLine["whoActs"],
          commandLine["cause"],
          `comment on the issue: ${String(commandLine["command"])}`,
        ],
      );
    }
  });

  it("tells how Hail is doing with nothing beside the known fields", () => {
    const pause = { program: "codex", reason: "allowance", until: now, scopeId: "marked" } as const;
    const due = { job: "run.merge", since: now, repo: "marked" } as const;
    const health = { pauses: [pause], mergingStopped: true, oldestDue: due, actor: "marked" };
    const result = snapshotOf({ ...list(), health }, { everySeconds: 30 });
    assert.deepEqual(result.health, {
      pauses: [{ program: "codex", reason: "allowance", until: now }],
      mergingStopped: true,
      oldestDue: { job: "run.merge", since: now },
    });
    assert.equal(snapshotOf(list(), { everySeconds: 30 }).health, null);
  });

  it("has an explicit stable key set and caps entries while keeping true totals", () => {
    const snapshot = snapshotOf(list(), { everySeconds: 30, most: 0 });
    assert.deepEqual(Object.keys(snapshot).sort(), [
      "everySeconds",
      "health",
      "issues",
      "pullRequests",
      "readAt",
      "schema",
      "worker",
    ]);
    assert.deepEqual(Object.keys(snapshot.worker).sort(), ["lastSign", "state"]);
    assert.deepEqual(Object.keys(snapshot.pullRequests).sort(), [
      "counts",
      "entries",
      "shown",
      "total",
    ]);
    assert.deepEqual(Object.keys(snapshot.issues).sort(), ["counts", "entries", "shown", "total"]);
    assert.equal(snapshot.pullRequests.total, 9);
    assert.equal(snapshot.pullRequests.shown, 0);
    const one = snapshotOf(list(), { everySeconds: 30 });
    const keys = [
      "cause",
      "assumed",
      "code",
      "command",
      "doingSince",
      "kind",
      "number",
      "order",
      "place",
      "parent",
      "part",
      "parts",
      "path",
      "pullRequest",
      "repository",
      "reviews",
      "runs",
      "usage",
      "shadow",
      "since",
      "waitsFor",
      "state",
      "who",
      "next",
    ];
    assert.deepEqual(Object.keys(one.pullRequests.entries[0] ?? {}).sort(), [...keys].sort());
    assert.deepEqual(Object.keys(one.issues.entries[0] ?? {}).sort(), [...keys].sort());
  });

  it("keeps state, actor, cause and command facts field by field for each CLI state", () => {
    const snapshot = snapshotOf(list(), { everySeconds: 30 });
    const entry = snapshot.pullRequests.entries[0];
    assert.ok(entry);
    const direct = statusOf(prFacts, now);
    assert.deepEqual(
      [entry.state, entry.who, entry.cause, entry.command],
      [direct.state, direct.who, direct.cause, direct.command],
    );
    const issue = snapshot.issues.entries[0];
    assert.ok(issue);
    const issueDirect = issueStatusOf(issueFacts, now);
    assert.deepEqual(
      [issue.state, issue.who, issue.cause, issue.command],
      [issueDirect.state, issueDirect.who, issueDirect.cause, "comment on the issue: bot:answer"],
    );
  });

  it("reports what happened oldest first, the newest twenty, and drops it for want of room", () => {
    const pathOf = (path: StatusFacts["path"] = [], runMost?: number) => {
      const source = {
        ...list(),
        entries: [{ facts: { ...prFacts, path }, status: statusOf(prFacts, now) }],
      };
      const options = { everySeconds: 30, ...(runMost === undefined ? {} : { runMost }) };
      return snapshotOf(source, options).pullRequests.entries[0]?.path;
    };
    type Step = "opted-in" | "review-passed" | "merged" | "closed";
    const step = (name: Step, minute: number) => ({
      ...{ step: name, at: new Date(now.getTime() + minute * 60_000) },
    });
    const [asked, passed, merged, closed] = [
      ...[step("opted-in", 1), step("review-passed", 2), step("merged", 3), step("closed", 4)],
    ] as const;
    assert.ok(asked && passed && merged && closed);
    assert.deepEqual(pathOf([merged, passed, asked]), [asked, passed, merged]);
    assert.deepEqual(pathOf([closed, asked]), [asked, closed]);
    // A merge says it already.
    assert.deepEqual(pathOf([closed, merged]), [merged]);
    const many = Array.from({ length: 25 }, (_, index) => step("review-passed", index));
    assert.deepEqual(pathOf(many), many.slice(5));
    assert.equal(pathOf([asked], 0), undefined);
  });

  it("drops unknown reason codes and operator chosen worker versions", () => {
    const source = list();
    const first = source.entries[0];
    assert.ok(first);
    const bad = {
      ...first,
      status: { ...first.status, code: "private-phrase" },
      facts: {
        ...prFacts,
        stop: {
          reason: "private-phrase",
          at: now,
          retryLimit: null,
          retryAtCeiling: false,
          extendedAt: null,
        },
      },
    };
    const result = snapshotOf({ ...source, entries: [bad] }, { everySeconds: 1 });
    assert.equal(result.pullRequests.entries[0]?.code, null);
    assert.equal(result.pullRequests.entries[0]?.cause, "The reason is not known.");
    assert.equal(JSON.stringify(result).includes("private-version"), false);
  });

  it("does not carry free text from agent, review, wait, or status fields into the snapshot or page", () => {
    const mark = "marked-free-text-731";
    const source = list();
    const first = source.entries[0];
    assert.ok(first);
    const tainted = {
      ...first,
      facts: {
        ...prFacts,
        wait: { reason: "external-pending", since: now, until: null },
        agent: {
          startedAt: now,
          lastOutputAt: null,
          tool: { name: mark, since: now },
          idleLimitMs: null,
        },
        reviews: [{ source: mark, verdict: mark, head: "head", at: now }],
      },
      status: { ...first.status, doing: mark, next: { step: mark, at: now } },
    };
    const result = snapshotOf({ ...source, entries: [tainted] }, { everySeconds: 30 });
    assert.equal(JSON.stringify(result).includes(mark), false);
    assert.equal(statusPage(result, { now }).includes(mark), false);
  });

  it("lets only narrow model and effort text through and keeps bounded usage summaries", () => {
    const mark = "marked agent sign-in budget name";
    const first = list().entries[0];
    assert.ok(first);
    const work = new Map([
      [
        first.facts.threadKey,
        {
          runs: [
            {
              job: "other" as const,
              model: mark,
              effort: mark,
              startedAt: now,
              endedAt: null,
              ended: "unknown" as const,
              tokens: null,
              costUsd: null,
            },
          ],
          runCount: 14,
          tokens: 900,
          costUsd: 1.25,
          unpriced: 2,
        },
      ],
    ]);
    const result = snapshotOf({ ...list(), work }, { everySeconds: 30 });
    const entry = result.pullRequests.entries[0];
    assert.ok(entry);
    assert.deepEqual(entry.runs[0], {
      job: "other",
      model: null,
      effort: null,
      startedAt: now,
      endedAt: null,
      ended: "unknown",
      tokens: null,
      costUsd: null,
    });
    assert.deepEqual(entry.usage, { runs: 14, tokens: 900, costUsd: 1.25, unpriced: 2 });
    assert.equal(JSON.stringify(result).includes(mark), false);
  });

  it("holds no name of a budget and no strange command", () => {
    const source = list();
    const first = source.entries[0];
    assert.ok(first);
    const of = (code: string, command: string) => {
      const entry = {
        ...first,
        status: { ...first.status, state: "needs-you" as const, code, command },
      };
      return snapshotOf({ ...source, entries: [entry] }, { everySeconds: 30 });
    };
    for (const code of ["budget-launch", "budget-launch-again", "no-progress-budget-launch"]) {
      const text = JSON.stringify(of(code, "comment: go"));
      assert.equal(text.includes("launch"), false, code);
      assert.match(text, /"code":"[^"]*budget/u);
    }
    const said = (command: string) => of("hold", command).pullRequests.entries[0]?.command;
    for (const word of ["bot:unhold", "/unhold", "team.bot/unhold_now-2"]) {
      assert.equal(
        said(`comment on the pull request: ${word}`),
        `comment on the pull request: ${word}`,
      );
    }
    for (const word of ["x".repeat(66), "a\u202eb", "\u00e4rger", "a&b", "https://a.example?x=1"]) {
      assert.equal(
        said(`comment on the pull request: ${word}`),
        "use the command in Hail's notice",
      );
    }
  });

  it("lets every sentence of `hail status` out as it is", () => {
    const source = readFileSync(new URL("../../src/core/status.ts", import.meta.url), "utf8");
    const from = source.indexOf("const RETRY =");
    const block = source.slice(
      from,
      source.indexOf("\n}", source.indexOf("function commandForStop")),
    );
    const sentences = [...block.matchAll(/(?:return|[=?:])\s"([^"\n]* [^"\n]*)"/gu)].map(
      ([, text = ""]) => text.replace(/\{\w+\}/u, "bot:word"),
    );
    assert.ok(sentences.length >= 9);
    const first = list().entries[0];
    assert.ok(first);
    for (const command of [...sentences, "merge it on the code host"]) {
      const entry = { ...first, status: { ...first.status, state: "needs-you" as const, command } };
      const result = snapshotOf({ ...list(), entries: [entry] }, { everySeconds: 30 });
      assert.equal(result.pullRequests.entries[0]?.command, command);
    }
  });

  it("says of a review only whose it was, how it ended and whether it is of this version", () => {
    const source = list();
    const first = source.entries[0];
    assert.ok(first);
    const review = (from: string, verdict: string, head: string) => ({
      ...{ source: from, verdict, head, at: now },
    });
    const reviews = [
      review("internal", "pass", "h"),
      review("internal-unpushed", "changes", "h"),
      review("acme-reviewer", "pass", "old"),
      review("decline", "free text", "h"),
    ];
    const entry = { ...first, facts: { ...prFacts, head: "h", reviews } };
    const result = snapshotOf({ ...source, entries: [entry] }, { everySeconds: 30 });
    assert.deepEqual(result.pullRequests.entries[0]?.reviews, [
      { source: "internal", verdict: "pass", forThisHead: true, at: now },
      { source: "internal", verdict: "changes", forThisHead: true, at: now },
      { source: "external", verdict: "pass", forThisHead: false, at: now },
      { source: "decline", verdict: "other", forThisHead: true, at: now },
    ]);
  });

  it("says of the worker what `hail status` says", () => {
    const at = (minutes: number): Date => new Date(now.getTime() - minutes * 60_000);
    const signedIn = (
      running: number,
      lastSign: Date | null,
      stoppedCleanly: boolean,
    ): StatusList => ({
      ...list(),
      workers: { running, withAgent: true, lastSign, stoppedCleanly, versions: [] },
    });
    const busy = (minutes: number): StatusList => {
      const source = list();
      const first = source.entries[0];
      assert.ok(first);
      const job = {
        ...{ kind: "run.review", claimed: true, since: at(60), lastSign: at(minutes) },
        ...{ queuedAt: at(61), runAfter: at(61), attempts: 0 },
      };
      const facts = { ...prFacts, job } as unknown as typeof first.facts;
      return { ...source, entries: [{ ...first, facts }] };
    };
    for (const [source, state] of [
      [signedIn(1, now, false), "running"],
      [signedIn(0, at(9), true), "stopped"],
      [signedIn(0, at(9), false), "lost"],
      [signedIn(0, null, false), "unknown"],
      [busy(1), "running"],
      [busy(3), "unknown"],
    ] as const) {
      assert.equal(snapshotOf(source, { everySeconds: 30 }).worker.state, state);
      assert.equal(workerOf(source).state, state);
    }
  });
});
