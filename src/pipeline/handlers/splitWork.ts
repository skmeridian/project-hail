/** Works on an issue that was split: creates its parts in order and follows them to the end. */
import type { BuildItem, BuildItemPatch, BuildItemState } from "../../core/buildItems.js";
import type { BuildPartProgress } from "../../core/buildItems.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import type { IssuePartCreateResult, IssueParts } from "../../forge/types.js";
import { isHostError } from "../../forge/types.js";
import { mayBuild } from "../build/mayBuild.js";
import { partMarker, partText } from "../build/partText.js";
import { partsOfRound, splitProgress } from "../build/splitProgress.js";
import type { PlanAnswer } from "../types.js";
import type { BuildScope } from "./buildFacts.js";
import { factsOf, readBuild } from "./buildFacts.js";
import { ownershipLost } from "./common.js";
import { effect } from "./effect.js";
import { requireAbsent } from "./postAbsent.js";

/** One issue per part, round and plan. */
export const ISSUE_PART_EFFECT = "issue.part";
/** The relation between a part and its parent on the code host. */
export const ISSUE_PART_LINK_EFFECT = "issue.part-link";

/** What the look at the parent lends to this work. */
export interface SplitSteps {
  /** Writes the parent's row. False: it has moved on. */
  move(row: BuildItem, to: BuildItemState, patch: BuildItemPatch): Promise<boolean>;
  /** Says a stored reason on the parent, once a round. */
  tell(reason: string): Promise<void>;
  look(issue: number): NewJob;
}

export interface SplitEnd {
  readonly code: string;
  readonly sentence: string;
  readonly next: readonly NewJob[];
}

/** How often the parts are looked at although nothing told of a change. */
const PARTS_MS = 30 * 60_000;
/** The parent could not be read, or its label is in doubt. */
const DOUBT_MS = 5 * 60_000;

const MOVED = "build-row-moved";
const WITHDRAWN = new Error("the parent issue does not ask for its parts any more");

const later = ({ now }: BuildScope, ms: number): Date => new Date(now().getTime() + ms);

/** Whether the parent is open and carries a maintainer's label, read again now. */
async function parentStands(scope: BuildScope, row: BuildItem): Promise<boolean> {
  const reading = await readBuild(scope);
  if (reading.read?.kind !== "issue") return false;
  const none = { ok: true, value: "none" } as const;
  const { facts } = await factsOf(scope, reading.read.issue, row, reading, none);
  // A maintainer may change the text meanwhile. The parts are those of the plan that was made.
  const ruling = mayBuild({ ...facts, plannedDigest: { ok: true, value: null } });
  return ruling.outcome === "go";
}

/**
 * The issue of one part: created now, or found again after a crash.
 *
 * Invariant: after a create whose outcome is unknown, or whose number was not
 * stored, the issue is looked for by its marker, and only two readings with
 * time between them prove that there is none.
 */
async function issueOf(
  scope: BuildScope,
  ctx: HandlerContext,
  host: IssueParts,
  row: BuildItem,
  part: BuildPartProgress,
): Promise<number | "withdrawn" | "missing"> {
  const { deps, repo, build } = scope;
  const own = partsOfRound(row);
  const at = own.indexOf(part);
  // Stored by the look that split it, from an answer that passed the schema.
  const planned = (row.plan as PlanAnswer | null)?.parts[at];
  if (planned === undefined) return "missing";
  const marker = partMarker(row, part);
  // The label was set before the plan, so before any part of it.
  const since = row.optedAt ?? row.createdAt;
  const text = partText({
    ...{ part: planned, number: part.number, parentIssue: row.issue },
    ...{ waitsFor: own[at - 1]?.issue ?? null, labelName: build.label },
    tags: [build.tags.approve, build.tags.answer],
  });
  const key = {
    ...{ threadKey: ctx.job.threadKey, kind: ISSUE_PART_EFFECT },
    key: `r${String(part.round)}:${String(part.number)}:${row.planDigest ?? ""}`,
  };
  const find = async (): Promise<IssuePartCreateResult | null> => {
    const found = await host.findByMarker(repo, marker, since);
    if (found.outcome === "unknown")
      throw new TransientError("the issues Hail created could not all be read");
    if (found.outcome === "found") {
      const { number, duplicate, otherNumber } = found;
      return { number, duplicate, otherNumber, reason: null };
    }
    await requireAbsent(deps, key);
    return null;
  };
  const wanted = async (): Promise<void> => {
    if (!(await parentStands(scope, row))) throw WITHDRAWN;
  };
  try {
    await wanted();
    const result = await effect(
      deps,
      ctx,
      scope,
      key,
      () => host.create(repo, { ...text, marker, since }),
      async () => {
        const found = await find();
        return found === null ? { happened: false } : { happened: true, value: found };
      },
      // Once more when the write leaves, because it may have waited behind others.
      wanted,
    );
    if (result.status === "not-owned") throw ownershipLost();
    if (result.status === "shadowed") return "withdrawn";
    const issue = result.status === "done" ? result.value : await find();
    if (issue === null) return "missing";
    if (issue.duplicate) {
      const { number, otherNumber } = issue;
      ctx.log.event("build.part-duplicate", { issue: row.issue, part: number, other: otherNumber });
    }
    return issue.number;
  } catch (error) {
    if (error === WITHDRAWN) return "withdrawn";
    throw error;
  }
}

/** Shows the part under its parent on the code host. It decides nothing, so a refusal is only noted. */
async function link(
  scope: BuildScope,
  ctx: HandlerContext,
  host: IssueParts,
  parent: number,
  child: number,
): Promise<boolean> {
  const key = {
    ...{ threadKey: ctx.job.threadKey, kind: ISSUE_PART_LINK_EFFECT, key: String(child) },
  };
  const make = () => host.link(scope.repo, parent, child);
  try {
    // The host reads the relation before it writes one, so after an unknown outcome it is simply made again.
    const probe = () => Promise.resolve({ happened: false as const });
    const result = await effect(scope.deps, ctx, scope, key, make, probe);
    if (result.status === "not-owned") throw ownershipLost();
    return result.status === "done" && result.value.outcome === "linked";
  } catch (error) {
    if (!isHostError(error) || error.kind === "transient" || error.kind === "rate_limited")
      throw error;
    ctx.log.event("build.part-unlinked", { issue: parent, part: child, error: error.kind });
    return false;
  }
}

/**
 * One look at an issue in state `split`, in live mode.
 *
 * Invariants:
 * - Every part has at most one issue, and a part is begun only when the one
 *   before it has its issue and its row. A worker may die between any two
 *   writes: the next look goes on from what is stored.
 * - Before each new issue the parent is read again. Without its label nothing
 *   more is created.
 * - Hail never closes the parent.
 */
export async function splitWork(
  scope: BuildScope,
  ctx: HandlerContext,
  steps: SplitSteps,
): Promise<SplitEnd> {
  const { items } = scope.planning;
  const { issueParts: host } = scope.host;
  const read = async (): Promise<BuildItem | null> => {
    const row = await items.get(scope.key);
    return row?.state === "split" ? row : null;
  };
  const end = (code: string, sentence: string, next: readonly NewJob[] = []): SplitEnd => ({
    ...{ code, sentence, next },
  });
  const moved = () => end(MOVED, "The issue changed meanwhile.", [steps.look(scope.key.issue)]);
  const finish = async (
    row: BuildItem,
    to: "question" | "done" | "stopped",
    code: string,
    sentence: string,
    patch: BuildItemPatch = {},
  ): Promise<SplitEnd> => {
    const all = { reason: code, nextTryAt: null, unreadWaitAt: null, ...patch };
    if (!(await steps.move(row, to, all))) return moved();
    await steps.tell(code);
    return end(code, sentence);
  };
  /** Ends the split at a part. The parts behind it end first, or nothing would ever end them. */
  const stopAt = async (row: BuildItem, part: number, code: string): Promise<SplitEnd> => {
    const behind = partsOfRound(row).filter(({ number }) => number > part);
    for (const { issue } of behind) {
      const child = issue === null ? null : await items.get({ ...scope.key, issue });
      if (child === null || ["done", "stopped", "opening", "open"].includes(child.state)) continue;
      await ctx.heartbeat();
      const patch = { reason: "build-part-stopped", nextTryAt: null, unreadWaitAt: null };
      const key = { ...scope.key, issue: child.issue };
      if (!(await items.compareAndSet(key, child.state, child.revision, "stopped", patch)))
        return moved();
    }
    const ruling = { concerns: [], partNumber: part };
    return finish(row, "stopped", code, `Part ${String(part)} stopped the split.`, { ruling });
  };

  let row = await read();
  if (row === null) return moved();
  if (row.held !== null) return end("build-held", "The issue is on hold.");
  if (host === undefined) {
    const sentence = "The code host cannot create the parts.";
    return finish(row, "question", "build-split-unsupported", sentence);
  }
  for (const { number } of partsOfRound(row)) {
    row = await read();
    const part = row?.parts.find((item) => item.number === number);
    if (row === null || part === undefined) return moved();
    const saved = async (patch: Partial<BuildPartProgress>): Promise<boolean> => {
      const now = await read();
      if (now === null) return false;
      const parts = now.parts.map((item) =>
        item.number === number ? { ...item, ...patch } : item,
      );
      return steps.move(now, "split", { parts });
    };
    // One that ended decides below, before anything behind it is created.
    if (splitProgress(row, await items.list(scope.key)).kind !== "going") break;
    let { issue } = part;
    if (issue === null) {
      await ctx.heartbeat();
      const found = await issueOf(scope, ctx, host, row, part);
      if (found === "missing") return stopAt(row, number, "build-part-missing");
      if (found === "withdrawn") {
        const patch = { nextTryAt: later(scope, DOUBT_MS) };
        if (!(await steps.move(row, "split", patch))) return moved();
        return end("build-split-paused", "The parent issue is read again before the next part.");
      }
      issue = found;
      if (!(await saved({ issue, created: true }))) return moved();
    }
    const key = { ...scope.key, issue };
    if ((await items.get(key)) === null && !part.done) {
      const before = row.parts.find(
        (item) => item.round === part.round && item.number === number - 1,
      );
      await ctx.heartbeat();
      await items.insert({
        ...{ ...key, state: "waiting", reason: "build-part-waiting" },
        ...{ parentIssue: row.issue, part: number, waitsFor: before?.issue ?? null },
        ...{ optedBy: row.optedBy, optedAt: row.optedAt },
      });
      const child = await items.get(key);
      if (child?.parentIssue !== row.issue || child.part !== number)
        return stopAt((await read()) ?? row, number, "build-part-row-conflict");
      await ctx.heartbeat();
      if (await link(scope, ctx, host, row.issue, issue)) {
        if (!(await saved({ linked: true }))) return moved();
      }
    }
  }

  row = await read();
  if (row === null) return moved();
  const all = partsOfRound(row).every(({ created }) => created);
  if (all && scope.build.rules.splitNotice === "comment") {
    await steps.tell("build-split-created");
    row = await read();
    if (row === null) return moved();
  }
  const progress = splitProgress(row, await items.list(scope.key));
  const { round } = row;
  const isDone = (number: number): boolean =>
    progress.kind === "done" || (progress.kind === "going" && progress.done.includes(number));
  const parts = row.parts.map((part) =>
    part.round === round && isDone(part.number) ? { ...part, done: true } : part,
  );
  if (progress.kind === "stopped") return stopAt(row, progress.part, "build-part-stopped");
  if (progress.kind === "done")
    return finish(row, "done", "build-split-done", "Every part is done.", { parts });
  const patch = { parts, nextTryAt: later(scope, PARTS_MS), unreadWaitAt: null };
  if (!(await steps.move(row, "split", patch))) return moved();
  const next = progress.start === null ? [] : [steps.look(progress.start)];
  return end("build-split", "The parts are being built.", next);
}
