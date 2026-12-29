import assert from "node:assert/strict";

import type { CodeHost, PrRef, RepoRef } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WouldEffect, WriteMode } from "../../../src/forge/writeGuard.js";
import type { ServiceKey, WriteMethod } from "../../../src/forge/writeOps.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";

/** `<service>.<method>` for every write the forge contract has, derived from the guard's own table. */
export type WriteOp = { [S in ServiceKey]: `${S}.${WriteMethod<S> & string}` }[ServiceKey];

export interface World {
  readonly repo: RepoRef;
  readonly pr: PrRef;
  readonly head: string;
  readonly threadId: string;
  readonly issue: PrRef;
  readonly part: number;
}

/** Fails loudly when the fake lacks an optional member a test needs. */
function need<T>(value: T | undefined): T {
  assert.ok(value !== undefined, "the fake offers every optional member");
  return value;
}

/** Stands in for an optional method the fake should have offered. */
const absent = (): Promise<never> => Promise.reject(new Error("the fake lacks this member"));

/**
 * One valid call per write method. The `Record<WriteOp, ...>` type is the
 * compile-time half of the exhaustiveness check: a write added to the forge
 * contract must be classified in `FORGE_METHOD_ACCESS` (or the source does not
 * compile) and must then get a call here (or this file does not compile).
 */
export const CALLS: Record<WriteOp, (host: CodeHost, world: World) => Promise<unknown>> = {
  "prs.create": (host, w) =>
    host.prs.create(w.repo, { head: "feature/old", base: "main", title: "Add", body: "Text" }),
  "prs.update": (host, w) => host.prs.update(w.pr, { title: "Renamed" }),
  "prs.setDraft": (host, w) => host.prs.setDraft(w.pr, true),
  "prs.merge": (host, w) => host.prs.merge(w.pr, { method: "squash", expectedHead: w.head }),
  "checks.publishOwn": (host, w) => {
    const check = { name: "hail/review", sha: w.head, state: "success", summary: "Fine" } as const;
    return host.checks.publishOwn?.(w.repo, check) ?? absent();
  },
  "comments.post": (host, w) => host.comments.post({ kind: "pr", ...w.pr }, "A notice"),
  "reviews.approve": (host, w) => host.reviews.approve(w.pr, "Fine", { expectedHead: w.head }),
  "reviews.requestReview": (host, w) => host.reviews.requestReview?.(w.pr, ["bob"]) ?? absent(),
  "threads.reply": (host, w) => host.threads.reply(w.pr, w.threadId, "Done"),
  "threads.setResolved": (host, w) =>
    host.threads.setResolved?.(w.pr, w.threadId, true) ?? absent(),
  "repo.deleteBranch": (host, w) => host.repo.deleteBranch(w.repo, "feature/old", "b".repeat(40)),
  "identity.pushCredentials": (host, w) => host.identity.pushCredentials(w.repo),
  "labels.add": (host, w) => need(host.labels).add({ kind: "pr", ...w.pr }, ["hail"]),
  "labels.remove": (host, w) => need(host.labels).remove({ kind: "pr", ...w.pr }, ["hail"]),
  "labels.ensure": (host, w) => need(host.labels).ensure(w.repo, { name: "hail", color: "aaaaaa" }),
  "issues.create": (host, w) => need(host.issues).create(w.repo, { title: "Idea", body: "Text" }),
  "issues.update": (host, w) => need(host.issues).update(w.issue, { state: "closed" }),
  "branchSync.updateFromBase": (host, w) => need(host.branchSync).updateFromBase(w.pr, w.head),
  "ciReruns.rerun": (host, w) => need(host.ciReruns).rerun(w.repo, "run-1"),
  "mergeQueue.enqueue": (host, w) => need(host.mergeQueue).enqueue(w.pr, w.head),
  "mergeQueue.dequeue": (host, w) => need(host.mergeQueue).dequeue(w.pr),
  "issueParts.create": (host, w) =>
    need(host.issueParts).create(w.repo, {
      title: "Part",
      body: "Text",
      marker: "hail-part.7",
      since: new Date(0),
    }),
  "issueParts.link": (host, w) => need(host.issueParts).link(w.repo, w.issue.number, w.part),
  "issueParts.close": (host, w) => need(host.issueParts).close(w.repo, w.part),
};
export const OPS = Object.keys(CALLS) as WriteOp[];

export function setup(mode: WriteMode | (() => WriteMode)): {
  fake: FakeCodeHost;
  host: CodeHost;
  log: MemoryLogger;
  sunk: WouldEffect[];
  world: World;
} {
  const fake = new FakeCodeHost();
  const repo = fake.addRepo("octo-org/widgets");
  const pr = fake.addPr();
  const thread = fake.addThread(pr.ref);
  const issue = fake.addIssue();
  const part = fake.addIssue();
  fake.setBranch(repo, "feature/old", "b".repeat(40));
  fake.setBranch(repo, "main", "c".repeat(40));
  fake.enableMergeQueue(repo, pr.baseBranch);
  fake.addPipeline(repo, {
    id: "run-1",
    key: "ci",
    ref: pr.headBranch,
    headSha: pr.headSha,
    status: "completed",
    conclusion: "failure",
  });
  fake.clearCalls();
  const log = new MemoryLogger();
  const sunk: WouldEffect[] = [];
  const decide = typeof mode === "function" ? mode : (): WriteMode => mode;
  const host = guardWrites(fake, decide, {
    log,
    effects: { would: (effect) => void sunk.push(effect) },
    clock: { now: () => new Date("2026-03-01T00:00:00Z") },
  });
  const world = {
    repo,
    pr: pr.ref,
    head: pr.headSha,
    threadId: thread.id,
    issue: issue.ref,
    part: part.ref.number,
  };
  return { fake, host, log, sunk, world };
}
