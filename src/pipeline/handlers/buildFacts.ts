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
import { issueFacts } from "../build/issueFacts.js";
import type { IssueFacts, ParentBuildFacts } from "../build/issueFacts.js";
import type { BuildFacts } from "../build/mayBuild.js";
import type { HandlerDeps, RepoSettings } from "./deps.js";
import type { BuildSettings, PlanningPorts } from "./ports.js";
import { markerLine, marksPart, partMarker } from "../build/partText.js";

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
  /** Another issue, without its comments. Null: it is gone or could not be read. */
  readonly issueOf: (number: number) => Promise<IssueView | null>;
}

const unread = { ok: false } as const;

/** Whether the open pull requests matter. An issue without a row and without the label is left alone, so they are not read. */
export function shouldReadOpenPulls(input: {
  readonly state: "open" | "closed";
  readonly labels: IssueView["labels"];
  readonly label: string;
  readonly hasRow: boolean;
}): boolean {
  return (
    input.state === "open" &&
    (input.hasRow || !input.labels.known || hasLabel(input.labels.value, input.label))
  );
}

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

/** Other issues by number, each read at most once for a reading, without their comments. */
function issueReader({ host, repo }: BuildScope): BuildReading["issueOf"] {
  const asked = new Map<number, Promise<IssueView | null>>();
  return (number) => {
    const known = asked.get(number);
    if (known !== undefined) return known;
    const reading = orUnread(async () =>
      host.issueSource === undefined
        ? null
        : host.issueSource.read({ repo, number }, { commentLimit: 1 }),
    ).then((found) => (found?.kind === "issue" ? found.issue : null));
    asked.set(number, reading);
    return reading;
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
  const row = await scope.planning.items.get(key);
  const issue = read?.kind === "issue" ? read.issue : null;
  const pulls =
    issue !== null &&
    shouldReadOpenPulls({
      state: issue.state,
      labels: issue.labels,
      label: scope.build.label,
      hasRow: row !== null,
    })
      ? await orUnread(() => host.prs.list(repo, { state: "open" }))
      : null;
  return {
    read,
    repositoryReadable: readable === null ? unread : { ok: true, value: true },
    pulls,
    roleOf: roleReader(scope),
    issueOf: issueReader(scope),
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
  // The one that Hail is opening is no reason against opening it.
  const own = scope.deps.self(scope.repo.forgeId).accountIds.filter((id) => id !== "");
  const others =
    row?.state !== "opening"
      ? pulls
      : pulls.filter(
          ({ ref, author, headBranch, headIsFork }) =>
            ref.number !== row.pullNumber &&
            !(!headIsFork && headBranch === row.branch && own.includes(author.id ?? "")),
        );
  const found = others.find(
    ({ ref, body }) =>
      ref.number === row?.pullNumber || closesIssue(body, scope.repo, scope.key.issue),
  );
  return { ok: true, value: found ? { state: "open", number: found.ref.number } : "none" };
}

/** Nothing about a parent is known, so a part waits. */
const UNREAD_PARENT: ParentBuildFacts = {
  ...{ parentOpen: unread, parentLabelOn: unread, parentLabelBy: unread, labels: unread },
  ...{ parentMarker: "", childCreatorId: unread, childMarker: unread },
};

/**
 * Whether the default branch contains the merge of an earlier part, so that a
 * plan is made from a tip that has it. It is no proof that the work is still
 * there: a revert keeps the merge. The planner reads the tip as it is.
 */
async function onDefaultBranch({ host, repo }: BuildScope, earlier: BuildItem): Promise<boolean> {
  // It ended without a pull request: there was nothing to do.
  if (earlier.pullNumber === null || earlier.pullState !== "merged") return true;
  const branch = await host.repo.defaultBranch(repo);
  // A branch that moved is no proof. A code host that cannot say so is not taken for a yes.
  return (await host.prs.mergedInto?.({ repo, number: earlier.pullNumber }, branch)) ?? false;
}

/** The issue before this one in its split, and how far that is. */
async function before(scope: BuildScope, row: BuildItem): Promise<ParentBuildFacts["waitsFor"]> {
  if (row.waitsFor === null) return undefined;
  const earlier = await scope.planning.items.get({ ...scope.key, issue: row.waitsFor });
  if (earlier === null) return { number: row.waitsFor, state: unread };
  const { state } = earlier;
  const done = state === "done";
  // Only one that is about to be planned needs the tip. A pull request that is merged stays so.
  const plans = row.state === "waiting" || row.state === "planning";
  if (done && plans) {
    // Other issues are ranked with this answer too, so a failed read is no error of the look.
    const there = await orUnread(() => onDefaultBranch(scope, earlier));
    if (there !== true)
      return { number: row.waitsFor, state: { ok: true, value: "wait" }, unseen: true };
  }
  const value = done ? "done" : state === "stopped" ? "stop" : "wait";
  return { number: row.waitsFor, state: { ok: true, value } };
}

/** What a part is judged by: the opt-in of the issue it belongs to, and that Hail made it for that issue. */
async function parentFacts(
  scope: BuildScope,
  child: IssueView,
  row: BuildItem,
  { roleOf, issueOf }: Pick<BuildReading, "roleOf" | "issueOf">,
): Promise<ParentBuildFacts> {
  if (row.parentIssue === null) return UNREAD_PARENT;
  const [parent, parentRow, waitsFor] = await Promise.all([
    issueOf(row.parentIssue),
    scope.planning.items.get({ ...scope.key, issue: row.parentIssue }),
    before(scope, row),
  ]);
  const part = parentRow?.parts.find(({ issue }) => issue === row.issue);
  /** Whatever ended the parent's opt-in ended the one that this part stands on. */
  const nothingStands = (): ParentBuildFacts => {
    const nobody = { ok: true, value: { accountId: "", role: "none" } } as const;
    const no = { ok: true, value: false } as const;
    const known = { ok: true, value: "" } as const;
    return {
      ...{ parentOpen: { ok: true, value: true }, parentLabelOn: no, parentLabelBy: nobody },
      ...{ labels: unread, parentMarker: "", childCreatorId: known, childMarker: known },
      ...(waitsFor === undefined ? {} : { waitsFor }),
    };
  };
  if (parentRow?.state === "stopped") return nothingStands();
  if (parent === null || parentRow === null || part === undefined) return UNREAD_PARENT;
  const { facts, rank } = await issueFacts({
    ...{ view: parent, row: parentRow, roleOf, openPullRequest: unread, parent: null },
    ...{ hailAccountIds: [], now: scope.now() },
    settings: { enabled: scope.build.enabled, label: scope.build.label },
  });
  // The parent's own look ends the split for an edit by a stranger. Until then no part goes on either.
  if (facts.labelOn.ok && facts.labelOn.value) {
    if (!facts.optInHistory.ok) return UNREAD_PARENT;
    if (facts.optInHistory.value.state === "needs-label") return nothingStands();
  }
  const marker = partMarker(parentRow, part);
  return {
    ...{ parentOpen: facts.open, parentLabelOn: facts.labelOn, parentLabelBy: facts.appliedBy },
    ...{ labels: rank.labels, parentMarker: marker },
    // A deleted account made it, so Hail did not.
    childCreatorId: child.authorId.known ? { ok: true, value: child.authorId.value ?? "" } : unread,
    childMarker: child.body.known
      ? { ok: true, value: child.body.value.includes(markerLine(marker)) ? marker : "" }
      : unread,
    ...(waitsFor === undefined ? {} : { waitsFor }),
  };
}

export async function factsOf(
  scope: BuildScope,
  view: IssueView | null,
  row: BuildItem | null,
  reading: Pick<BuildReading, "roleOf" | "issueOf">,
  openPullRequest: BuildFacts["openPullRequest"],
): Promise<IssueFacts> {
  const hailAccountIds = scope.deps.self(scope.repo.forgeId).accountIds.filter((id) => id !== "");
  const label = scope.build.label;
  const ownPart =
    view?.authorId.known === true &&
    hailAccountIds.includes(view.authorId.value ?? "") &&
    view.body.known &&
    marksPart(view.body.value);
  let parent: ParentBuildFacts | null = null;
  if (row !== null && row.parentIssue !== null && view !== null)
    parent = await parentFacts(scope, view, row, reading);
  // Its row is written right after the issue. Until then a label on it is not taken for an opt-in.
  if (row === null && ownPart && view.labels.known && hasLabel(view.labels.value, label))
    parent = UNREAD_PARENT;
  return issueFacts({
    ...{ view: view ?? { kind: "unread" as const }, row, openPullRequest, hailAccountIds, parent },
    ...{ roleOf: reading.roleOf, now: scope.now() },
    settings: { enabled: scope.build.enabled, label },
  });
}

const hasLabel = (labels: readonly string[], label: string): boolean =>
  labels.some((item) => item.toLowerCase() === label.toLowerCase());

/** What {@link decideLook} is asked, and the facts behind it. */
export interface BuildQuestion {
  readonly input: DecideLookInput;
  readonly facts: IssueFacts;
  /** The open pull requests by Hail that the code host shows, or null when it could not be asked. */
  readonly openByHail: readonly number[] | null;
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
  const { read, pulls } = reading;
  const view = read?.kind === "issue" ? read.issue : null;
  const facts = await factsOf(scope, view, row, reading, openPullOf(scope, reading, row));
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
      const theirs = await factsOf(scope, issue, other, reading, { ok: true, value: "none" });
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
  const openByHail =
    pulls?.filter(({ author }) => ours.has(author.id ?? "")).map(({ ref }) => ref.number) ?? null;
  const count = countOpenByHail(openByHail, rows);
  const issue: LookIssue =
    read === null
      ? { kind: "unread" }
      : read.kind === "issue"
        ? { kind: "issue", number: read.issue.number, state: read.issue.state }
        : read.kind === "pull"
          ? read
          : { kind: "absent", repositoryReadable: reading.repositoryReadable };
  return {
    ...{ facts, openByHail },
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
