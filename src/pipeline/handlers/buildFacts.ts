/** Reads what one look at an issue is decided from. Every read is of now, and what failed stays unread. */
import { askedOnce, readRole } from "../../authz/roleReader.js";
import { countOpenByHail } from "../../core/buildItems.js";
import type { BuildItem, BuildItemKey } from "../../core/buildItems.js";
import { classifyError } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { CodeHost, IssueRead, IssueView, PullRequest, RepoRef } from "../../forge/types.js";
import type { DecideLookInput, LookIssue, LookRow } from "../build/decideLook.js";
import { wantsSlot } from "../build/decideLook.js";
import type { AccountRole, Read } from "../build/facts.js";
import { maintains } from "../build/facts.js";
import { parseMarkers } from "../../util/markers.js";
import { issueFacts } from "../build/issueFacts.js";
import type { IssueFacts, ParentBuildFacts } from "../build/issueFacts.js";
import type { BuildFacts } from "../build/mayBuild.js";
import type { HandlerDeps, RepoSettings } from "./deps.js";
import type { BuildSettings, PlanningPorts } from "./ports.js";
import { partMarkerFor } from "../build/partText.js";

/** The repository and the issue of one job, all of it checked. */
export interface BuildScope {
  readonly deps: HandlerDeps;
  readonly planning: PlanningPorts;
  readonly host: CodeHost;
  readonly repo: RepoRef;
  readonly key: BuildItemKey;
  readonly settings: RepoSettings;
  readonly build: BuildSettings;
  /** The ownership epoch the job started under; `effect()` refuses to write under another. */
  readonly epoch: number;
  readonly now: () => Date;
}

/** One reading of the issue, enough to decide again after a write of Hail's own row. */
export interface BuildReading {
  readonly read: IssueRead | null;
  readonly repositoryReadable: Read<boolean>;
  readonly pulls: readonly PullRequest[] | null;
  readonly roleOf: (accountId: string) => Promise<Read<AccountRole>>;
}

const unread = { ok: false } as const;

/** Null when the read failed for a reason that may pass. A limit, a pause and a lost lease go to the queue. */
async function orUnread<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    const { retryClass } = classifyError(error);
    if (retryClass === "transient" || (retryClass === "fatal" && isHostError(error))) return null;
    throw error;
  }
}

/** Roles by account id, each read at most once for a job. */
function roleReader(scope: BuildScope): BuildReading["roleOf"] {
  const lookup = askedOnce(scope.deps.permissions(scope.repo.forgeId));
  return async (accountId) => {
    const subject = { actor: { id: accountId, login: "" }, repo: scope.repo };
    const { resolution } = await readRole(lookup, scope.settings.authz.sources, subject);
    const { role, unreadable } = resolution;
    const known: AccountRole = { accountId, role };
    // A source that could not be read may only raise the role.
    return maintains(known) || unreadable.length === 0 ? { ok: true, value: known } : unread;
  };
}

const COMMENTS = 100;
const MOST_PAGES = 10;

/** The issue with all of its comments, or with an unread rest when there are too many. */
async function readIssue(scope: BuildScope, number: number): Promise<IssueRead | null> {
  const { host, repo } = scope;
  const source = host.issueSource;
  if (source === undefined) return null;
  const ref = { repo, number };
  const first = await orUnread(() => source.read(ref, { commentLimit: COMMENTS }));
  if (first?.kind !== "issue") return first;
  const comments = [...first.issue.comments];
  let next = first.issue.commentsNext;
  for (let page = 1; page < MOST_PAGES && next.known && next.value !== null; page += 1) {
    const commentCursor = next.value;
    const more = await orUnread(() => source.read(ref, { commentLimit: COMMENTS, commentCursor }));
    if (more?.kind !== "issue") return null;
    comments.push(...more.issue.comments);
    next = more.issue.commentsNext;
  }
  return { kind: "issue", issue: { ...first.issue, comments, commentsNext: next } };
}

export async function readBuild(scope: BuildScope): Promise<BuildReading> {
  const { host, repo, key } = scope;
  const read = await readIssue(scope, key.issue);
  const readable =
    read?.kind === "absent" ? await orUnread(() => host.repo.defaultBranch(repo)) : "";
  const pulls =
    read?.kind === "issue" && read.issue.state === "open"
      ? await orUnread(() => host.prs.list(repo, { state: "open" }))
      : null;
  return {
    read,
    repositoryReadable: readable === null ? unread : { ok: true, value: true },
    pulls,
    roleOf: roleReader(scope),
  };
}

const WORDS = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+`;

/** Whether a description says that its pull request closes this issue of this repository. */
export function closesIssue(body: string, repo: RepoRef, issue: number): boolean {
  const slug = repo.slug.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const target = String.raw`(?:(?:${slug})?#|https?://[^\s/]+/${slug}/issues/)${String(issue)}\b`;
  return new RegExp(WORDS + target, "iu").test(body);
}

function openPullOf(
  scope: BuildScope,
  { pulls }: BuildReading,
  row: BuildItem | null,
): BuildFacts["openPullRequest"] {
  if (pulls === null) return unread;
  const found = pulls.find(
    ({ ref, body }) =>
      ref.number === row?.pullNumber || closesIssue(body, scope.repo, scope.key.issue),
  );
  return { ok: true, value: found ? { state: "open", number: found.ref.number } : "none" };
}

async function parentFacts(
  scope: BuildScope,
  child: IssueView | null,
  row: BuildItem | null,
  roleOf: BuildReading["roleOf"],
): Promise<ParentBuildFacts | null> {
  if (row?.parentIssue == null) return null;
  const source = scope.host.issueSource;
  if (source === undefined)
    return {
      parentOpen: unread,
      parentLabelOn: unread,
      parentLabelBy: unread,
      parentMarker: "",
      childCreatorId: unread,
      childMarker: unread,
    };
  let parent: IssueView | null = null;
  try {
    const result = await source.read(
      { repo: scope.repo, number: row.parentIssue },
      { commentLimit: 0 },
    );
    if (result.kind === "issue") parent = result.issue;
  } catch {
    /* unread remains unread */
  }
  const part =
    child === null
      ? null
      : {
          number: row.part ?? 0,
          round: 1,
          issue: row.issue,
          created: true,
          linked: false,
          done: false,
        };
  const parentRow = await scope.planning.items.get({ ...scope.key, issue: row.parentIssue });
  const saved =
    parentRow?.parts.find((item) => item.issue === row.issue && item.number === row.part) ?? part;
  const expected = parentRow !== null && saved !== null ? partMarkerFor(parentRow, saved) : "";
  const touch = parent?.applied.known
    ? parent.applied.value
        .filter((item) => item.label.toLowerCase() === scope.build.label.toLowerCase())
        .at(-1)
    : undefined;
  const actor = touch?.accountId.known ? await roleOf(touch.accountId.value) : unread;
  const raw = child?.body.known ? child.body.value : "";
  const marker =
    raw === ""
      ? ""
      : (parseMarkers(raw, "hail")
          .map(({ fields }) => fields["part"] ?? "")
          .find((value) => value !== "") ?? "");
  const fallback = raw.match(/<!-- (hail\.part-[A-Za-z0-9.-]{1,64}) -->/u)?.[1] ?? "";
  const parentPart = parentRow?.parts.find(
    (item) => item.issue === row.issue && item.number === row.part,
  );
  const waitsFor =
    parentPart === undefined
      ? undefined
      : (parentRow?.parts.find(
          (item) => item.round === parentPart.round && item.number === parentPart.number - 1,
        )?.issue ?? null);
  const previous =
    waitsFor === null || waitsFor === undefined
      ? null
      : await scope.planning.items.get({ ...scope.key, issue: waitsFor });
  return {
    parentOpen: parent === null ? unread : { ok: true, value: parent.state === "open" },
    parentLabelOn:
      parent === null || !parent.labels.known
        ? unread
        : {
            ok: true,
            value: parent.labels.value.some(
              (label) => label.toLowerCase() === scope.build.label.toLowerCase(),
            ),
          },
    parentLabelBy: actor,
    parentMarker: expected,
    childCreatorId:
      child?.authorId?.known && child.authorId.value !== null
        ? { ok: true, value: child.authorId.value }
        : unread,
    childMarker: child?.body.known ? { ok: true, value: marker || fallback } : unread,
    ...(waitsFor === undefined || waitsFor === null
      ? {}
      : {
          waitsFor: {
            number: waitsFor,
            state:
              previous === null
                ? unread
                : {
                    ok: true,
                    value:
                      previous.state === "stopped"
                        ? "stop"
                        : previous.state === "done" || previous.pullState === "merged"
                          ? "done"
                          : "wait",
                  },
          },
        }),
  };
}

export async function factsOf(
  scope: BuildScope,
  view: IssueView | null,
  row: BuildItem | null,
  roleOf: BuildReading["roleOf"],
  openPullRequest: BuildFacts["openPullRequest"],
): Promise<IssueFacts> {
  let parent = await parentFacts(scope, view, row, roleOf);
  const hailIds = scope.deps.self(scope.repo.forgeId).accountIds;
  const orphanMarker =
    view?.authorId?.known === true &&
    view.authorId.value !== null &&
    hailIds.includes(view.authorId.value) &&
    view.body.known &&
    /<!-- hail\.part-[A-Za-z0-9.-]{1,64} -->/u.test(view.body.value);
  if (row === null && orphanMarker) {
    // E11: a Hail-created marked issue without its durable row is unresolved, never a stranger opt-in.
    parent = {
      parentOpen: unread,
      parentLabelOn: unread,
      parentLabelBy: unread,
      parentMarker: "",
      childCreatorId: unread,
      childMarker: unread,
    };
  }
  return issueFacts({
    ...{ view: view ?? { kind: "unread" as const }, row, roleOf, openPullRequest },
    hailAccountIds: scope.deps.self(scope.repo.forgeId).accountIds.filter((id) => id !== ""),
    settings: { enabled: scope.build.enabled, label: scope.build.label },
    parent,
    now: scope.now(),
  });
}

/** What {@link decideLook} is asked, and the facts behind it. */
export interface BuildQuestion {
  readonly input: DecideLookInput;
  readonly facts: IssueFacts;
}

/**
 * Puts the question together from one reading and the rows as they are now.
 * The places of other issues cost a read each, so they are left out unless
 * `ranked`: they matter only when this issue could be planned.
 */
export async function questionOf(
  scope: BuildScope,
  reading: BuildReading,
  row: BuildItem | null,
  ranked: boolean,
): Promise<BuildQuestion> {
  const { build, key, planning } = scope;
  const { read, pulls, roleOf } = reading;
  const view = read?.kind === "issue" ? read.issue : null;
  const facts = await factsOf(scope, view, row, roleOf, openPullOf(scope, reading, row));
  const rows = await planning.items.list(key);
  const now = scope.now();
  const placed: LookRow[] = [];
  const closed = new Set<number>();
  const unreadParts = new Set<number>();
  for (const other of rows) {
    if (other.issue === key.issue) {
      placed.push({ row: other, rank: facts.rank });
    } else if (ranked && wantsSlot({ row: other }, now)) {
      const found = await readIssue(scope, other.issue);
      const issue = found?.kind === "issue" ? found.issue : null;
      const theirs = await factsOf(scope, issue, other, roleOf, { ok: true, value: "none" });
      placed.push({ row: other, rank: issue === null ? null : theirs.rank });
    } else {
      placed.push({ row: other, rank: null });
    }
  }
  if (row?.state === "done" || row?.state === "stopped") {
    for (const part of row.parts) {
      const child = part.issue;
      if (child === null || !part.created || part.done) continue;
      if (rows.some(({ issue }) => issue === child)) continue;
      const found = await readIssue(scope, child);
      if (found?.kind === "issue" && found.issue.state === "closed") closed.add(child);
      if (found === null) unreadParts.add(child);
    }
  }
  const ours = new Set(scope.deps.self(key.forge).accountIds);
  const count = countOpenByHail(
    pulls?.filter(({ author }) => ours.has(author.id ?? "")).map(({ ref }) => ref.number) ?? null,
    rows,
  );
  const issue: LookIssue =
    read === null
      ? { kind: "unread" }
      : read.kind === "issue"
        ? { kind: "issue", number: read.issue.number, state: read.issue.state }
        : read.kind === "pull"
          ? read
          : { kind: "absent", repositoryReadable: reading.repositoryReadable };
  return {
    facts,
    input: {
      ...{ enabled: build.enabled, issue, facts: facts.facts, optedInAt: facts.optedInAt, row },
      ...{ rows: placed, order: build.order, maxOpenPrs: build.maxOpenPrs, now },
      openCount: count.known ? { ok: true, value: count.value } : unread,
      slotTaken: {
        ok: true,
        value: rows.some(
          ({ issue: number, state }) =>
            number !== key.issue && (state === "planning" || state === "building"),
        ),
      },
      maxAttempts: build.attempts,
      closedIssues: closed,
      unreadIssues: unreadParts,
    },
  };
}
