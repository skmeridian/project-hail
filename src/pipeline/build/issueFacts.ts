/** Build the shared rule inputs from one fully joined issue read. */
import { hashIssueText, optInStands } from "../../core/buildItems.js";
import type { BuildItem } from "../../core/buildItems.js";
import type { IssueView, Known, LabelTouch } from "../../forge/types/issueSource.js";
import type { PlanComment } from "./brief.js";
import { maintains } from "./facts.js";
import type { AccountRole, Read } from "./facts.js";
import type { BuildFacts } from "./mayBuild.js";
import type { AppliedLabel, RankItem, WaitFor } from "./rankBuilds.js";

export interface IssueBuildSettings {
  readonly enabled: boolean;
  readonly label: string;
}

export interface ParentBuildFacts {
  readonly parentOpen: Read<boolean>;
  readonly parentLabelOn: Read<boolean>;
  readonly parentLabelBy: Read<AccountRole>;
  /** Labels on the parent. They count for its parts too: for their place in line and the choice of the agent. */
  readonly labels: Read<readonly AppliedLabel[]>;
  readonly parentMarker: string;
  readonly childCreatorId: Read<string>;
  readonly childMarker: Read<string>;
  /**
   * The part before this one, when there is one. The code host's own
   * "blocked by" links are not read in this version.
   */
  readonly waitsFor?: WaitFor;
}

export interface IssueFactsInput {
  readonly view: IssueView | { readonly kind: "unread" };
  readonly row: BuildItem | null;
  readonly roleOf: (accountId: string) => Promise<Read<AccountRole>>;
  readonly hailAccountIds: readonly string[];
  readonly settings: IssueBuildSettings;
  readonly parent: ParentBuildFacts | null;
  readonly openPullRequest: BuildFacts["openPullRequest"];
  readonly now: Date;
}

export interface IssueFacts {
  readonly facts: BuildFacts;
  readonly rank: RankItem;
  /**
   * Every comment. Unread when a page, a text or a time is missing: a
   * maintainer's decision may be in it, so nobody plans without it.
   */
  readonly comments: Read<readonly PlanComment[]>;
  /** When the build label was last set. */
  readonly optedInAt: Read<string>;
  readonly labels: Read<readonly string[]>;
  readonly textDigest: Read<string>;
}

const unread = <T>(): Read<T> => ({ ok: false });
const read = <T>(value: T): Read<T> => ({ ok: true, value });

/** The host's time, or null when it is unread or no time. */
function timeOf(value: Known<string>): Date | null {
  if (!value.known) return null;
  const time = new Date(value.value);
  return Number.isNaN(time.getTime()) ? null : time;
}

/** Stands for the author of a comment whose account is gone. It has the form of an id, and no account has it. */
const NO_ACCOUNT = "0";

type RoleOf = (accountId: string | null) => Promise<Read<AccountRole>>;

async function commentsOf(view: IssueView, role: RoleOf): Promise<Read<readonly PlanComment[]>> {
  if (!view.commentsNext.known || view.commentsNext.value !== null) return unread();
  const comments: PlanComment[] = [];
  for (const { id, authorId, edited, editorId, createdAt, text, minimized } of view.comments) {
    if (minimized.known && minimized.value) continue;
    if (!text.known || !createdAt.known) return unread();
    const lastEditor: PlanComment["lastEditor"] =
      edited.known && !edited.value
        ? { state: "never edited" }
        : edited.known && editorId.known
          ? { state: "account", account: await role(editorId.value) }
          : { state: "unread" };
    comments.push({
      id,
      by: authorId.known ? await role(authorId.value) : unread(),
      lastEditor,
      included: true,
      authorId: (authorId.known ? authorId.value : null) ?? NO_ACCOUNT,
      at: createdAt.value,
      text: text.value.value,
    });
  }
  return read(comments);
}

/** Role reads are memoized so author/editor identity is fetched only once. */
export async function issueFacts(input: IssueFactsInput): Promise<IssueFacts> {
  if ("kind" in input.view) {
    return {
      facts: {
        enabled: input.settings.enabled,
        open: unread(),
        labelOn: unread(),
        appliedBy: unread(),
        digest: unread(),
        optInHistory: unread(),
        plannedDigest: read(input.row?.textHash ?? null),
        parentConsent: unread(),
        openPullRequest: input.openPullRequest,
      },
      rank: { number: input.row?.issue ?? 0, optedInAt: unread(), labels: unread() },
      comments: unread(),
      labels: unread(),
      optedInAt: unread(),
      textDigest: unread(),
    };
  }
  const view = input.view;
  const roles = new Map<string, Promise<Read<AccountRole>>>();
  const role = (id: string | null): Promise<Read<AccountRole>> => {
    if (id === null) return Promise.resolve(read({ accountId: "", role: "none" }));
    let result = roles.get(id);
    if (result === undefined) {
      result = input.roleOf(id);
      roles.set(id, result);
    }
    return result;
  };
  const maintainer = async (id: string): Promise<"maintainer" | "other" | null> => {
    const result = await role(id);
    if (!result.ok) return null;
    return maintains(result.value) ? "maintainer" : "other";
  };
  const title = view.title;
  const body = view.body;
  const textDigest = body.known ? read(hashIssueText(title, body.value)) : unread<string>();
  const applied = view.applied.known ? view.applied.value : null;
  const labelTouch = applied
    ?.filter((item) => item.label.toLowerCase() === input.settings.label.toLowerCase())
    .at(-1);
  const labelOn = view.labels.known
    ? read(
        view.labels.value.some(
          (label) => label.toLowerCase() === input.settings.label.toLowerCase(),
        ),
      )
    : unread<boolean>();
  const labelActor = labelTouch?.accountId.known
    ? await role(labelTouch.accountId.value)
    : unread<AccountRole>();
  const bodyHistory = view.bodyEdits.known
    ? {
        edits: await Promise.all(
          view.bodyEdits.value.edits.map(async (item) => ({
            at: timeOf(item.at),
            editor: item.editorId.known ? await maintainer(item.editorId.value) : null,
          })),
        ),
        complete: view.bodyEdits.value.complete,
        ...(view.bodyEdits.value.lastEditedAt === null
          ? {}
          : { lastEditedAt: new Date(view.bodyEdits.value.lastEditedAt) }),
      }
    : null;
  const titleHistory = view.titleRenames.known
    ? {
        edits: await Promise.all(
          view.titleRenames.value.map(async (item) => ({
            at: timeOf(item.at),
            editor: item.editorId.known ? await maintainer(item.editorId.value) : null,
          })),
        ),
        complete: true,
      }
    : null;
  // Without a label of its own a part stands on the one its parent was split with.
  const inherited = input.parent === null ? null : (input.row?.optedAt ?? null);
  const ownAt = labelTouch === undefined ? inherited : timeOf(labelTouch.at);
  const optedInAt = ownAt === null ? unread<string>() : read(ownAt.toISOString());
  const standing = optInStands({
    body: bodyHistory,
    title: titleHistory,
    labelAt: ownAt,
    stored: input.row?.textHash ?? null,
    storedAt: input.row?.textHashAt ?? null,
    now: textDigest.ok ? textDigest.value : null,
  });
  const optInHistory: BuildFacts["optInHistory"] =
    standing.outcome === "unknown"
      ? unread()
      : standing.outcome === "needs-label"
        ? read({ state: "needs-label" })
        : read({ state: "stands", digest: standing.digest });
  const parentConsent =
    input.parent === null
      ? read(null)
      : !input.parent.parentOpen.ok ||
          !input.parent.parentLabelOn.ok ||
          !input.parent.parentLabelBy.ok ||
          !input.parent.childCreatorId.ok ||
          !input.parent.childMarker.ok
        ? unread<{
            readonly labelOn: boolean;
            readonly open: boolean;
            readonly appliedBy: AccountRole;
            readonly childCreatorId: string;
            readonly hailAccountIds: readonly string[];
            readonly childMarker: string;
            readonly parentMarker: string;
          } | null>()
        : read({
            labelOn: input.parent.parentLabelOn.value,
            open: input.parent.parentOpen.value,
            appliedBy: input.parent.parentLabelBy.value,
            childCreatorId: input.parent.childCreatorId.value,
            hailAccountIds: input.hailAccountIds,
            childMarker: input.parent.childMarker.value,
            parentMarker: input.parent.parentMarker,
          });
  const comments = await commentsOf(view, role);
  const labels: Read<readonly string[]> = view.labels.known ? read(view.labels.value) : unread();
  const ownLabels: Read<readonly AppliedLabel[]> = view.applied.known
    ? read(
        await Promise.all(
          view.applied.value.map(async (item: LabelTouch) => ({
            name: item.label,
            appliedBy: item.accountId.known
              ? await role(item.accountId.value)
              : unread<AccountRole>(),
          })),
        ),
      )
    : unread();
  const parentLabels = input.parent === null ? read([]) : input.parent.labels;
  const rankedLabels =
    ownLabels.ok && parentLabels.ok
      ? read([...ownLabels.value, ...parentLabels.value])
      : unread<readonly AppliedLabel[]>();
  return {
    facts: {
      enabled: input.settings.enabled,
      open: read(view.state === "open"),
      labelOn,
      appliedBy: labelActor,
      digest: textDigest,
      optInHistory,
      plannedDigest: read(input.row?.textHash ?? null),
      parentConsent,
      openPullRequest: input.openPullRequest,
    },
    rank: {
      number: view.number,
      optedInAt,
      labels: rankedLabels,
      ...(input.row?.order === null || input.row?.order === undefined
        ? {}
        : {
            manual:
              input.row.order.kind === "not-now"
                ? { kind: "not now" as const }
                : input.row.order.kind === "position"
                  ? { kind: "position" as const, at: input.row.order.position ?? 0 }
                  : { kind: "next" as const },
          }),
      ...(input.row?.waitsFor === null || input.row?.waitsFor === undefined
        ? {}
        : {
            waitsFor:
              input.parent?.waitsFor?.number === input.row.waitsFor
                ? input.parent.waitsFor
                : { number: input.row.waitsFor, state: unread() },
          }),
      ...(input.row?.held === undefined ? {} : { held: read(input.row.held) }),
    },
    comments,
    labels,
    optedInAt,
    textDigest,
  };
}
