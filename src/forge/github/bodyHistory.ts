import { hasInstructionLine } from "../../util/tags.js";
import { isHostError } from "../types.js";
import type { Actor, BodyHistory, BodyRevision, PullRequest } from "../types.js";
import type { GitHubApi } from "./api.js";
import { at, optString, reqArray, reqInt, reqString } from "./json.js";
import type { JsonRecord } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";
import { pullNode, pullVariables } from "./pulls.js";

const WHAT = "GitHub response";

/** Most versions of a body that are read. A longer history is not complete. */
export const MAX_REVISIONS = 100;

/** The body, its author and its edits, all in one read. */
export const BODY_HISTORY_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      body lastEditedAt
      author { ${ACTOR_FIELDS} } editor { ${ACTOR_FIELDS} }
      userContentEdits(first: ${String(MAX_REVISIONS)}) {
        totalCount nodes { editedAt deletedAt diff editor { ${ACTOR_FIELDS} } }
      }
    }
  }
}`;

/** The same text, whatever its line endings. */
function sameText(a: string, b: string): boolean {
  return a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n");
}

/**
 * Who last edited the body of `pull`, from a `pullRequest` node selected with
 * {@link BODY_HISTORY_QUERY}: the editor, null when nobody edited it, or
 * undefined when that is not certain. Pure.
 *
 * Invariant: fails closed. The answer belongs to exactly the text in
 * `pull.body`; a node that holds another text was read after an edit and says
 * nothing about this one. Accounts are compared by id only. An edit by an
 * account that is gone or hidden, by anything but a user or an app, or one on
 * which GitHub's own fields disagree, is undefined. An app is reported as the
 * bot it is; whether it is Hail or a stranger is for the caller's trust rules.
 */
export function bodyEditorOf(node: JsonRecord, pull: PullRequest): Actor | null | undefined {
  if (!sameText(reqString(node, "body", WHAT), pull.body)) return undefined;
  const editedAt = optString(node, "lastEditedAt", WHAT);
  const editor = graphqlActor(at(node, "editor"));
  const edits = reqInt(node, "userContentEdits.totalCount", WHAT);
  const newest = reqArray(node, "userContentEdits.nodes", WHAT)[0];

  // The field itself: a deleted editor has no account and still edited.
  const noEditor = (at(node, "editor") ?? null) === null;
  if (editedAt === undefined && noEditor && edits === 0 && newest === undefined) {
    const id = graphqlActor(at(node, "author"))?.id;
    return id !== undefined && id === pull.author.id ? null : undefined;
  }
  if (editedAt === undefined || editor?.id === undefined || newest === undefined) return undefined;
  if (!["User", "Bot"].includes(String(at(node, "editor.__typename")))) return undefined;
  const sameEdit =
    optString(newest, "editedAt", WHAT) === editedAt &&
    graphqlActor(at(newest, "editor"))?.id === editor.id;
  return sameEdit ? editor : undefined;
}

/**
 * Every version of the body of `pull`, newest first, from the same node, or
 * undefined when they are not all there. Pure.
 *
 * GitHub's documentation calls the `diff` of an edit a summary. In fact it is
 * the whole text after the edit, and that is relied on only while it shows:
 * the newest one has to be the body itself. A version that was deleted, or
 * more versions than one page holds, make the history incomplete. So does an
 * oldest version that is not by the author of the pull request, by id, or whose
 * account is gone: the text it was opened with is missing then, and a line in
 * it would pass for the first editor's.
 */
export function bodyRevisionsOf(
  node: JsonRecord,
  pull: PullRequest,
): readonly BodyRevision[] | undefined {
  const edits = reqArray(node, "userContentEdits.nodes", WHAT);
  if (edits.length !== reqInt(node, "userContentEdits.totalCount", WHAT)) return undefined;
  if (edits.length === 0) return [{ body: pull.body, editor: pull.author }];
  const revisions: BodyRevision[] = [];
  for (const edit of edits) {
    const text = optString(edit, "diff", WHAT);
    if (text === undefined || optString(edit, "deletedAt", WHAT) !== undefined) return undefined;
    const editor = graphqlActor(at(edit, "editor"));
    const editedAt = optString(edit, "editedAt", WHAT);
    revisions.push({
      ...{ body: text, editor: editor?.id === undefined ? null : editor },
      ...(editedAt === undefined ? {} : { editedAt }),
    });
  }
  const opener = revisions.at(-1)?.editor?.id;
  if (opener === undefined || opener !== pull.author.id) return undefined;
  return sameText(revisions[0]?.body ?? "", pull.body) ? revisions : undefined;
}

/**
 * Reads who wrote the body of `pull`; the implementation of
 * `EditHistory.bodyHistory`. It costs one GraphQL request, and none when the
 * body has no line that could instruct, unless `anyText` asks all the same.
 *
 * Invariant: an answer that is refused, missing or incomplete is undefined.
 * A transient failure and a rate limit are thrown: the job then runs again
 * later, instead of going on without the instructions.
 */
export async function readBodyHistory(
  api: GitHubApi,
  pull: PullRequest,
  options: { readonly anyText?: boolean } = {},
): Promise<BodyHistory> {
  if (options.anyText !== true && !hasInstructionLine(pull.body)) return { editor: undefined };
  try {
    const data = await api.graphql(BODY_HISTORY_QUERY, pullVariables(pull.ref), {
      repo: pull.ref.repo,
    });
    const node = pullNode(data);
    const editor = bodyEditorOf(node, pull);
    const revisions = editor === undefined ? undefined : bodyRevisionsOf(node, pull);
    return { editor, ...(revisions === undefined ? {} : { revisions }) };
  } catch (error) {
    if (isHostError(error) && error.retryClass === "fatal") return { editor: undefined };
    throw error;
  }
}
