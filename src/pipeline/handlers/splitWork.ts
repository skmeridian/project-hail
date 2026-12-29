/** Carries a stored split through child creation, linking, and completion. */
import type { BuildItem, BuildPartProgress } from "../../core/buildItems.js";
import type { HandlerContext, JsonValue, NewJob } from "../../core/types.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { BUILD_LOOK_KIND } from "../../forge/issueLook.js";
import { repoKeyFor } from "../../forge/types.js";
import { formatDedupeKey, formatIssueThreadKey } from "../../util/threadKey.js";
import { mayBuild } from "../build/mayBuild.js";
import { partMarkerFor, partText } from "../build/partText.js";
import { judgeParts } from "../build/judgeAttempt.js";
import type { PartLink } from "../build/judgeAttempt.js";
import type { PlanAnswer } from "../types.js";
import type { BuildScope } from "./buildFacts.js";
import { readBuild, factsOf } from "./buildFacts.js";
import { effect, EffectUnsettledError } from "./effect.js";
import { requireAbsent } from "./postAbsent.js";
import { sayOnIssue } from "./issueTalk.js";

export const ISSUE_PART_EFFECT = "issue.part";
export const ISSUE_PART_LINK_EFFECT = "issue.part-link";
const PART_CREATE = ISSUE_PART_EFFECT;
const PART_LINK = ISSUE_PART_LINK_EFFECT;
const PARTS_LOOK_MS = 30 * 60_000;

function linkWasAbsent(row: BuildItem, number: number): boolean {
  const value = rulingObject(row.ruling);
  if (value === null) return false;
  const values = value["unlinkedParts"];
  return Array.isArray(values) && values.includes(number);
}

function rulingObject(value: JsonValue | null): Readonly<Record<string, JsonValue>> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Readonly<Record<string, JsonValue>>;
}

function planOf(row: BuildItem): PlanAnswer | null {
  if (row.plan === null || typeof row.plan !== "object" || Array.isArray(row.plan)) return null;
  const candidate = row.plan as unknown as PlanAnswer;
  return Array.isArray(candidate.parts) ? candidate : null;
}

async function parentStands(scope: BuildScope): Promise<boolean> {
  const reading = await readBuild(scope);
  if (reading.read?.kind !== "issue") return false;
  const parent = await factsOf(scope, reading.read.issue, null, reading.roleOf, {
    ok: true,
    value: "none",
  });
  const ruling = mayBuild({ ...parent.facts, parentConsent: { ok: true, value: null } });
  return ruling.outcome === "go";
}

async function savePart(
  scope: BuildScope,
  row: BuildItem,
  index: number,
  part: BuildPartProgress,
): Promise<boolean> {
  const parts = row.parts.map((item, at) => (at === index ? part : item));
  return scope.planning.items.compareAndSet(scope.key, row.state, row.revision, row.state, {
    parts,
  });
}

/** One call does bounded durable progress; a repeated job resumes from the row. */
export async function splitWork(
  scope: BuildScope,
  ctx: HandlerContext,
  initial: BuildItem,
): Promise<OutcomeWithFollowUps> {
  let row = (await scope.planning.items.get(scope.key)) ?? initial;
  if (row.state !== "split")
    return { kind: "done", summary: "The split row changed.", reason: "build-row-moved" };
  const ownRound = row.parts.filter((part) => part.round === row.round);
  const plan = planOf(row);
  if (plan === null)
    return { kind: "done", summary: "The split plan is unreadable.", reason: "build-split-unread" };
  if (scope.host.issueParts === undefined) {
    await scope.planning.items.compareAndSet(scope.key, row.state, row.revision, "question", {
      reason: "build-split-unsupported",
    });
    await sayOnIssue(
      scope,
      ctx,
      { ...row, state: "question", reason: "build-split-unsupported" },
      "build-split-unsupported",
    );
    return {
      kind: "done",
      summary: "The host cannot create issue parts.",
      reason: "build-split-unsupported",
    };
  }
  const childStates = new Map<number, "open" | "closed" | "unread">();
  for (const part of ownRound) {
    if (part.issue === null) continue;
    try {
      const read = await scope.host.issueSource?.read(
        { repo: scope.repo, number: part.issue },
        { commentLimit: 0 },
      );
      childStates.set(part.issue, read?.kind === "issue" ? read.issue.state : "unread");
    } catch {
      childStates.set(part.issue, "unread");
    }
  }
  for (const [index, saved] of ownRound.entries()) {
    let part = saved;
    if (part.issue !== null && childStates.get(part.issue) === "closed") {
      const child = await scope.planning.items.get({ ...scope.key, issue: part.issue });
      if (child === null && !part.done) {
        row = (await scope.planning.items.get(scope.key)) ?? row;
        const currentIndex = row.parts.findIndex(
          (item) => item.round === part.round && item.number === part.number,
        );
        const current = row.parts[currentIndex];
        if (current !== undefined)
          await savePart(scope, row, currentIndex, { ...current, done: true });
      }
      continue;
    }
    if (part.issue === null) {
      if (!(await parentStands(scope))) break;
      const marker = partMarkerFor(row, part);
      const predecessor = row.parts.find(
        (item) => item.round === part.round && item.number === part.number - 1,
      );
      const draftText = partText({
        plan,
        number: part.number,
        planIndex: index + 1,
        parentIssue: row.issue,
        waitsFor: predecessor?.issue ?? null,
        tags: [scope.build.tags.approve, scope.build.tags.answer],
      });
      const markerBody = `${draftText.body}\n\n${marker}`;
      const effectKey = {
        threadKey: ctx.job.threadKey,
        kind: PART_CREATE,
        key: `${part.round}:${part.number}:${row.planDigest ?? "missing"}`,
      };
      const since = row.optedAt ?? row.createdAt;
      const created = await effect(
        scope.deps,
        ctx,
        scope,
        effectKey,
        () =>
          scope.host.issueParts?.create(scope.repo, {
            ...draftText,
            body: markerBody,
            marker,
            since,
          }) as ReturnType<NonNullable<typeof scope.host.issueParts>["create"]>,
        async () => {
          const found = await scope.host.issueParts?.findByMarker(scope.repo, marker, since);
          if (found === undefined || found.outcome === "unknown")
            throw new EffectUnsettledError(PART_CREATE);
          if (found.outcome === "found")
            return {
              happened: true,
              value: {
                number: found.number,
                duplicate: found.duplicate,
                otherNumber: found.otherNumber,
                reason: found.duplicate
                  ? `duplicate-part-${String(found.otherNumber ?? found.number)}`
                  : null,
              },
            };
          await requireAbsent(scope.deps, effectKey);
          return { happened: false };
        },
        async () => {
          if (!(await parentStands(scope))) throw new Error("parent no longer stands");
        },
      );
      if (created.status === "not-owned")
        return { kind: "done", summary: "Ownership changed.", reason: "not-owned" };
      if (created.status === "shadowed") {
        ctx.log.event("build.shadow", {
          would: "create-part",
          issue: row.issue,
          part: part.number,
        });
        continue;
      }
      if (created.status === "done") {
        row = (await scope.planning.items.get(scope.key)) ?? row;
        const currentIndex = row.parts.findIndex(
          (item) => item.round === part.round && item.number === part.number,
        );
        const current = row.parts[currentIndex];
        if (current === undefined || current.issue !== null) continue;
        part = { ...current, issue: created.value.number, created: true };
        if (!(await savePart(scope, row, currentIndex, part))) continue;
        row = (await scope.planning.items.get(scope.key)) ?? row;
      }
    }
    if (part.issue === null) continue;
    const issueNumber = part.issue;
    const childKey = { ...scope.key, issue: issueNumber };
    const existing = await scope.planning.items.get(childKey);
    let child = existing;
    if (child === null) {
      const predecessor = row.parts.find(
        (item) => item.round === part.round && item.number === part.number - 1,
      );
      const inserted = await scope.planning.items.insert({
        ...childKey,
        state: "waiting",
        reason: "build-part-waiting",
        parentIssue: row.issue,
        part: part.number,
        waitsFor: predecessor?.issue ?? null,
        optedBy: row.optedBy,
        optedAt: row.optedAt,
      });
      child = await scope.planning.items.get(childKey);
      if (inserted.outcome === "part-exists" && child?.issue !== inserted.issue)
        return {
          kind: "done",
          summary: "A child issue row conflicts with this split.",
          reason: "build-part-row-conflict",
        };
    }
    if (existing !== null && (existing.parentIssue !== row.issue || existing.part !== part.number))
      return {
        kind: "done",
        summary: "A child issue row conflicts with this split.",
        reason: "build-part-row-conflict",
      };
    if (child === null) continue;
    if (!part.linked) {
      const linked = await effect(
        scope.deps,
        ctx,
        scope,
        {
          threadKey: ctx.job.threadKey,
          kind: PART_LINK,
          key: `${part.round}:${part.number}:${part.issue}`,
        },
        () =>
          scope.host.issueParts?.link(scope.repo, row.issue, issueNumber) as ReturnType<
            NonNullable<typeof scope.host.issueParts>["link"]
          >,
      );
      if (linked.status === "done" && linked.value.outcome === "linked") {
        row = (await scope.planning.items.get(scope.key)) ?? row;
        const currentIndex = row.parts.findIndex(
          (item) => item.round === part.round && item.number === part.number,
        );
        const current = row.parts[currentIndex];
        if (current !== undefined)
          await savePart(scope, row, currentIndex, { ...current, linked: true });
        row = (await scope.planning.items.get(scope.key)) ?? row;
      } else if (linked.status === "done" && linked.value.outcome === "not-linked") {
        row = (await scope.planning.items.get(scope.key)) ?? row;
        if (!linkWasAbsent(row, part.number)) {
          await scope.planning.items.compareAndSet(scope.key, row.state, row.revision, row.state, {
            ruling: {
              ...(rulingObject(row.ruling) ?? {}),
              unlinkedParts: [
                ...(Array.isArray(rulingObject(row.ruling)?.["unlinkedParts"])
                  ? (rulingObject(row.ruling)?.["unlinkedParts"] as readonly JsonValue[]).filter(
                      (value): value is number => typeof value === "number",
                    )
                  : []),
                part.number,
              ],
            },
          });
          row = (await scope.planning.items.get(scope.key)) ?? row;
        }
      } else if (linked.status === "already" && !linkWasAbsent(row, part.number)) {
        // The effect ledger proves a prior link write completed; the row CAS was the crashed step.
        row = (await scope.planning.items.get(scope.key)) ?? row;
        const currentIndex = row.parts.findIndex(
          (item) => item.round === part.round && item.number === part.number,
        );
        const current = row.parts[currentIndex];
        if (current !== undefined)
          await savePart(scope, row, currentIndex, { ...current, linked: true });
        row = (await scope.planning.items.get(scope.key)) ?? row;
      }
    }
  }
  row = (await scope.planning.items.get(scope.key)) ?? row;
  const completedRound = row.parts.filter((part) => part.round === row.round);
  const childRows = await scope.planning.items.list(scope.key);
  const links: PartLink[] = completedRound.flatMap((part) => {
    if (part.issue === null) return [];
    const child = childRows.find((candidate) => candidate.issue === part.issue);
    const closed = childStates.get(part.issue) === "closed";
    const done =
      part.done || (child?.state === "done" && closed) || (child === undefined && closed);
    const failed = child?.state === "stopped" || (closed && !done);
    const built = done && child !== undefined && child.pullNumber !== null;
    const merged = child?.pullState === "merged";
    const nothingLeft = done && child?.pullNumber === null;
    const result: PartLink["result"] = done
      ? { ok: true, value: nothingLeft ? "no-change/full" : "built" }
      : { ok: true, value: "none" };
    return [
      {
        number: part.issue,
        built: { ok: true, value: built },
        merged: { ok: true, value: merged },
        failed: { ok: true, value: failed },
        nothingLeft: { ok: true, value: nothingLeft },
        planOnBaseMove: { ok: true, value: { outcome: "keep", reason: "build-planned" } },
        result,
      },
    ];
  });
  const rulings = judgeParts(links);
  if (
    completedRound.length > 0 &&
    rulings.length === completedRound.length &&
    rulings.every(({ outcome }) => outcome === "done")
  ) {
    const current = await scope.planning.items.get(scope.key);
    if (current?.state === "split") {
      await scope.planning.items.compareAndSet(scope.key, current.state, current.revision, "done", {
        reason: "build-split-done",
        parts: current.parts.map((part) =>
          part.round === current.round ? { ...part, done: true } : part,
        ),
      });
      const ended = await scope.planning.items.get(scope.key);
      if (ended) await sayOnIssue(scope, ctx, ended, "build-split-done");
      return {
        kind: "done",
        summary: "Every part is done; a person closes the parent issue.",
        reason: "build-split-done",
      };
    }
  }
  const stopped = rulings.find(({ outcome }) => outcome === "stop");
  if (stopped !== undefined) {
    const current = await scope.planning.items.get(scope.key);
    if (current?.state === "split") {
      await scope.planning.items.compareAndSet(
        scope.key,
        current.state,
        current.revision,
        "stopped",
        { reason: "build-part-stopped", ruling: { partNumber: stopped.number } },
      );
      const ended = await scope.planning.items.get(scope.key);
      if (ended) await sayOnIssue(scope, ctx, ended, "build-part-stopped");
      return {
        kind: "done",
        summary: `Part ${String(stopped.number)} stopped the split.`,
        reason: "build-part-stopped",
      };
    }
  }
  const allCreated = row.parts
    .filter(({ round }) => round === row.round)
    .every(({ created }) => created);
  if (
    allCreated &&
    scope.build.rules.splitNotice === "comment" &&
    !row.notices.some(
      ({ reason, round }) => reason === "build-split-created" && round === row.round,
    )
  ) {
    await sayOnIssue(
      scope,
      ctx,
      { ...row, state: "split", reason: "build-split-created" },
      "build-split-created",
    );
    const current = await scope.planning.items.get(scope.key);
    if (current)
      await scope.planning.items.compareAndSet(
        scope.key,
        current.state,
        current.revision,
        current.state,
        { notices: [...current.notices, { reason: "build-split-created", round: current.round }] },
      );
  }
  const threadKey = formatIssueThreadKey(scope.repo.forgeId, row.repoId, row.issue);
  const next: NewJob = {
    kind: BUILD_LOOK_KIND,
    threadKey,
    dedupeKey: formatDedupeKey(threadKey, BUILD_LOOK_KIND),
    payload: {
      issue: row.issue,
      repoKey: repoKeyFor(scope.repo, scope.deps.forges.defaultForgeId),
    },
    availableAt: new Date(scope.now().getTime() + PARTS_LOOK_MS),
  };
  const nextPart = completedRound.find((part) => {
    if (part.issue === null) return false;
    const child = childRows.find((candidate) => candidate.issue === part.issue);
    if (child === undefined || child.state !== "waiting") return false;
    if (child.waitsFor === null) return true;
    const predecessor = childRows.find((candidate) => candidate.issue === child.waitsFor);
    return predecessor?.state === "done" || predecessor?.pullState === "merged";
  });
  const followUp =
    nextPart?.issue === null || nextPart === undefined
      ? next
      : {
          ...next,
          threadKey: formatIssueThreadKey(scope.repo.forgeId, row.repoId, nextPart.issue),
          dedupeKey: formatDedupeKey(
            formatIssueThreadKey(scope.repo.forgeId, row.repoId, nextPart.issue),
            BUILD_LOOK_KIND,
          ),
          payload: {
            issue: nextPart.issue,
            repoKey: repoKeyFor(scope.repo, scope.deps.forges.defaultForgeId),
          },
          availableAt: scope.now(),
        };
  return {
    kind: "done",
    summary: "Split progress was checked.",
    reason: "build-split",
    followUps: [followUp],
  };
}
