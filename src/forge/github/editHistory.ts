import { HostError } from "../types.js";
import type { Actor, ConsentGrant, EditHistory, Target } from "../types.js";
import { ownerAndName } from "./api.js";
import type { GitHubApi } from "./api.js";
import { readBodyHistory } from "./bodyHistory.js";
import { at, isRecord, optInt, optString, reqArray, reqString } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";

const WHAT = "GitHub response";

const SUBJECT = `author { ${ACTOR_FIELDS} } editor { ${ACTOR_FIELDS} } lastEditedAt`;

const EDITORS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      ... on Issue {
        ${SUBJECT}
        timelineItems(last: 1, itemTypes: [RENAMED_TITLE_EVENT]) {
          nodes { ... on RenamedTitleEvent { actor { ${ACTOR_FIELDS} } } }
        }
      }
      ... on PullRequest {
        ${SUBJECT}
        timelineItems(last: 1, itemTypes: [RENAMED_TITLE_EVENT]) {
          nodes { ... on RenamedTitleEvent { actor { ${ACTOR_FIELDS} } } }
        }
      }
    }
  }
}`;

// The labels now on the subject travel with every page, so "is the label
// still there" and "who added it" come from one consistent read.
const LABELED = `labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
        timelineItems(first: 100, after: $after, itemTypes: [LABELED_EVENT]) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on LabeledEvent { createdAt actor { ${ACTOR_FIELDS} } label { name } } }
        }`;

const REVIEW_REQUESTED = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(first: 100, after: $after, itemTypes: [REVIEW_REQUESTED_EVENT]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on ReviewRequestedEvent {
            createdAt
            actor { ${ACTOR_FIELDS} }
            requestedReviewer {
              ... on User { databaseId }
              ... on Bot { databaseId }
              ... on Mannequin { databaseId }
            }
          }
        }
      }
    }
  }
}`;

const LABELED_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      ... on Issue {
        ${LABELED}
      }
      ... on PullRequest {
        ${LABELED}
      }
    }
  }
}`;

function subject(data: unknown): Record<string, unknown> {
  const node = at(data, "repository.issueOrPullRequest");
  if (!isRecord(node)) throw new HostError("not_found", "GitHub has no such issue or pull request");
  return node;
}

/**
 * Builds the edit-history service.
 *
 * A body counts as instruction only if its last editor is trusted, so the
 * answers lean towards "unknown":
 *
 * - `body` is the author when the body was never edited, the editor when it
 *   was, and null when the editor's account is gone;
 * - `title` is the account behind the last rename, or the author when the
 *   title was never renamed;
 * - `labelAddedAt` is the latest time the label was added, or null when the
 *   timeline has no such event;
 * - `labelAppliedBy` is the account (with its stable id) and time of the most
 *   recent application of a label that is on the subject now. It is null when
 *   the label is absent, was never recorded, or was added by an account that
 *   no longer exists, and it throws when the history cannot be read whole or
 *   two accounts added the label at the same instant.
 * - `reviewRequestedBy` is who last requested that account as a reviewer.
 *   A team request does not match an account id. It throws when two accounts
 *   requested it at the same instant.
 */
export function createEditHistory(api: GitHubApi): Required<EditHistory> {
  return {
    async lastEditors(target: Target): Promise<{ body: Actor | null; title: Actor | null }> {
      const node = subject(
        await api.graphql(
          EDITORS_QUERY,
          { ...ownerAndName(target.repo), number: target.number },
          { repo: target.repo },
        ),
      );
      const author = graphqlActor(node["author"]);
      const edited = optString(node, "lastEditedAt", WHAT) !== undefined;
      const renames = reqArray(node, "timelineItems.nodes", WHAT);
      const lastRename = renames.at(-1);
      return {
        body: edited ? graphqlActor(node["editor"]) : author,
        title: lastRename === undefined ? author : graphqlActor(at(lastRename, "actor")),
      };
    },

    bodyHistory: (pull, options) => readBodyHistory(api, pull, options),

    async labelAddedAt(target: Target, label: string): Promise<string | null> {
      return (await lastApplication(api, target, label))?.at ?? null;
    },

    async labelAppliedBy(target: Target, label: string): Promise<ConsentGrant | null> {
      const last = await lastApplication(api, target, label);
      if (last === null || !last.present) return null;
      if (last.ambiguous) {
        throw new HostError("validation", "GitHub reports two accounts adding the label at once");
      }
      const id = last.actor?.id;
      // No account, or one without a stable id, is "no record": never a guess.
      if (last.actor === null || id === undefined) return null;
      return { actor: { ...last.actor, id }, at: last.at };
    },

    async reviewRequestedBy(target: Target, accountId: string): Promise<ConsentGrant | null> {
      if (target.kind !== "pr") return null;
      const last = await lastReviewRequest(api, target, accountId);
      if (last === null) return null;
      if (last.ambiguous) {
        throw new HostError(
          "validation",
          "GitHub reports two accounts requesting the review at once",
        );
      }
      const id = last.actor?.id;
      if (last.actor === null || id === undefined) return null;
      return { actor: { ...last.actor, id }, at: last.at };
    },
  };
}

interface ReviewRequest {
  readonly at: string;
  readonly actor: Actor | null;
  readonly ambiguous: boolean;
}

/** The latest request of `accountId` as a reviewer, read to the end or not at all. */
async function lastReviewRequest(
  api: GitHubApi,
  target: Target & { readonly kind: "pr" },
  accountId: string,
): Promise<ReviewRequest | null> {
  const events = await api.graphqlAll(
    REVIEW_REQUESTED,
    { ...ownerAndName(target.repo), number: target.number },
    (data) => {
      const node = at(data, "repository.pullRequest");
      if (!isRecord(node)) throw new HostError("not_found", "GitHub has no such pull request");
      return node["timelineItems"];
    },
    { repo: target.repo },
  );
  let latest: ReviewRequest | null = null;
  for (const event of events) {
    const reviewer = optInt(event, "requestedReviewer.databaseId", WHAT);
    if (reviewer === undefined || String(reviewer) !== accountId) continue;
    const when = reqString(event, "createdAt", WHAT);
    const actor = graphqlActor(at(event, "actor"));
    const order = latest === null ? 1 : Date.parse(when) - Date.parse(latest.at);
    if (latest !== null && order === 0) {
      const same: boolean = actor?.id !== undefined && actor.id === latest.actor?.id;
      latest = { at: when, actor, ambiguous: latest.ambiguous || !same };
    } else if (order > 0) {
      latest = { at: when, actor, ambiguous: false };
    }
  }
  return latest;
}

interface LabelApplication {
  readonly at: string;
  readonly actor: Actor | null;
  /** The label is on the subject now. */
  readonly present: boolean;
  /** Another account added the same label at the same instant. */
  readonly ambiguous: boolean;
}

/**
 * Reads the whole label timeline and returns the most recent time `label`
 * was added, with who added it. The list is read to the end or the call
 * throws `truncated`: consent may not rest on a partial history.
 */
async function lastApplication(
  api: GitHubApi,
  target: Target,
  label: string,
): Promise<LabelApplication | null> {
  // Label names are unique without regard to case.
  const wanted = label.toLowerCase();
  let present = false;
  const events = await api.graphqlAll(
    LABELED_QUERY,
    { ...ownerAndName(target.repo), number: target.number },
    (data) => {
      const node = subject(data);
      if (at(node, "labels.pageInfo.hasNextPage") === true) {
        throw new HostError("truncated", "the subject has more labels than one page holds");
      }
      present = reqArray(node, "labels.nodes", WHAT).some(
        (entry) => optString(entry, "name", WHAT)?.toLowerCase() === wanted,
      );
      return node["timelineItems"];
    },
    { repo: target.repo },
  );
  let latest: LabelApplication | null = null;
  for (const event of events) {
    if (optString(event, "label.name", WHAT)?.toLowerCase() !== wanted) continue;
    const when = reqString(event, "createdAt", WHAT);
    const actor = graphqlActor(at(event, "actor"));
    const order = latest === null ? 1 : Date.parse(when) - Date.parse(latest.at);
    if (latest !== null && order === 0) {
      const same: boolean = actor?.id !== undefined && actor.id === latest.actor?.id;
      latest = { at: when, actor, present, ambiguous: latest.ambiguous || !same };
    } else if (order > 0) {
      latest = { at: when, actor, present, ambiguous: false };
    }
  }
  return latest === null ? null : { ...latest, present };
}
