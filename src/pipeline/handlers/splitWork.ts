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
import { effect, isDone, recordFact } from "./effect.js";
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

/**
 * An issue that was created for a part although its number was never stored,
 * because the worker died in between. Read when the split ends, so that a
 * person hears of it. Null: no such issue is there.
 */
export async function unnotedPart(
  { host, repo }: Pick<BuildScope, "host" | "repo">,
  row: BuildItem,
): Promise<{ readonly part: number; readonly issue: number | null } | null> {
  // Parts are created in order, so only the first one without a number can have an issue.
  const part = partsOfRound(row).find(({ issue }) => issue === null);
  if (part === undefined || host.issueParts === undefined) return null;
  const since = row.optedAt ?? row.createdAt;
  const nobody = { part: part.number, issue: null };
  let found;
  try {
    found = await host.issueParts.findByMarker(repo, partMarker(row, part), since);
  } catch (error) {
    // Only what may pass is waited for: the end of the split matters more than this sentence.
    if (!isHostError(error) || error.kind === "transient" || error.kind === "rate_limited")
      throw error;
    return nobody;
  }
  if (found.outcome === "none") return null;
  return found.outcome === "found" ? { part: part.number, issue: found.number } : nobody;
}

/**
 * Shows the part under its parent on the code host. It decides nothing, so a
 * refusal is noted once and never tried again.
 */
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
  const refusal = { ...key, key: `${key.key}:refused` };
  if (await isDone(scope.deps, scope, refusal)) return false;
  const refused = async (reason: string): Promise<false> => {
    ctx.log.event("build.part-unlinked", { issue: parent, part: child, error: reason });
    await recordFact(scope.deps, scope, refusal, { reason });
    return false;
  };
  const make = () => host.link(scope.repo, parent, child);
  try {
    // The host reads the relation before it writes one, so after an unknown outcome it is simply made again.
    const probe = () => Promise.resolve({ happened: false as const });
    const result = await effect(scope.deps, ctx, scope, key, make, probe);
    if (result.status === "not-owned") throw ownershipLost();
    if (result.status === "done" && result.value.outcome === "not-linked")
      return await refused("not-linked");
    return result.status === "done" || result.status === "already";
  } catch (error) {
    if (!isHostError(error) || error.kind === "transient" || error.kind === "rate_limited")
      throw error;
    return refused(error.kind);
  }
}

/**
 * One look at an issue in state `split`, in live mode.
 *
 * Invariants:
 * - Every part has at most one issue, and a part is begun only when the one
 *   before it has its issue and its row. A worker may die between any two
 *   writes: the next look goes on from what is stored.
 * - A part that ends without its work ends those behind it at once. Those
 *   before it go on, and only when they are done the parent stops.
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
  /** Ends the parts behind one that stopped: nothing else would ever end them. False: a row moved on. */
  const endBehind = async (row: BuildItem, part: number): Promise<boolean> => {
    const behind = partsOfRound(row).filter(({ number }) => number > part);
    for (const { issue } of behind) {
      const child = issue === null ? null : await items.get({ ...scope.key, issue });
      if (
        child?.parentIssue !== row.issue ||
        ["done", "stopped", "opening", "open"].includes(child.state)
      )
        continue;
      await ctx.heartbeat();
      const patch = { reason: "build-part-stopped", nextTryAt: null, unreadWaitAt: null };
      const key = { ...scope.key, issue: child.issue };
      if (!(await items.compareAndSet(key, child.state, child.revision, "stopped", patch)))
        return false;
    }
    return true;
  };

  let row = await read();
  if (row === null) return moved();
  if (row.held !== null) {
    // A time that stays in the past would be due at every regular look.
    if (!(await steps.move(row, "split", { nextTryAt: later(scope, PARTS_MS) }))) return moved();
    return end("build-held", "The issue is on hold.");
  }
  if (host === undefined) {
    const sentence = "The code host cannot create the parts.";
    return finish(row, "question", "build-split-unsupported", sentence);
  }
  // A part that cannot get its issue or its row. The next look finds it again, so it is not stored.
  let broken: { readonly part: number; readonly code: string } | null = null;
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
    // Nothing is created behind one that ended.
    const now = splitProgress(row, await items.list(scope.key));
    if (now.kind !== "going" || (now.stop !== null && now.stop <= number)) break;
    let { issue } = part;
    if (issue === null) {
      await ctx.heartbeat();
      const found = await issueOf(scope, ctx, host, row, part);
      if (found === "missing") {
        broken = { part: number, code: "build-part-missing" };
        break;
      }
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
    }
    const child = await items.get(key);
    // The row of another issue's part, or of an issue that was opted in by itself.
    if (child !== null && (child.parentIssue !== row.issue || child.part !== number)) {
      broken = { part: number, code: "build-part-row-conflict" };
      break;
    }
    if (!part.linked) {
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
  const isBuilt = (number: number): boolean =>
    progress.kind === "done" || progress.done.includes(number);
  const parts = row.parts.map((part) =>
    part.round === round && isBuilt(part.number) ? { ...part, done: true } : part,
  );
  let stop: typeof broken = null;
  if (progress.kind === "stopped") stop = { part: progress.part, code: "build-part-stopped" };
  else if (progress.kind === "going" && progress.stop !== null)
    stop = { part: progress.stop, code: "build-part-stopped" };
  if (broken !== null && (stop === null || broken.part < stop.part)) stop = broken;
  if (stop !== null) {
    const { part: at, code } = stop;
    if (!(await endBehind(row, at))) return moved();
    if (partsOfRound(row).every(({ number }) => number >= at || isBuilt(number))) {
      // The one that is missing was looked for in this look already.
      const unnoted = code === "build-part-missing" ? null : await unnotedPart(scope, row);
      const left = unnoted === null ? {} : { unnoted };
      const ruling = { concerns: [], partNumber: at, ...left };
      const sentence = `Part ${String(at)} stopped the split.`;
      return finish(row, "stopped", code, sentence, { ruling, parts });
    }
  }
  if (progress.kind === "done")
    return finish(row, "done", "build-split-done", "Every part is done.", { parts });
  const patch = { parts, nextTryAt: later(scope, PARTS_MS), unreadWaitAt: null };
  if (!(await steps.move(row, "split", patch))) return moved();
  const start = progress.kind === "going" ? progress.start : null;
  const next = start === null ? [] : [steps.look(start)];
  return end("build-split", "The parts are being built.", next);
}
