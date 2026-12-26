import { hasInstructionLine } from "../../util/tags.js";
import { isHostError } from "../types.js";
import type { Actor, PullRequest } from "../types.js";
import type { GitHubApi } from "./api.js";
import { at, optString, reqArray, reqInt, reqString } from "./json.js";
import type { JsonRecord } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";
import { pullNode, pullVariables } from "./pulls.js";

const WHAT = "GitHub response";

/** The body, its author and its edits, all in one read. */
export const BODY_EDITOR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      body lastEditedAt
      author { ${ACTOR_FIELDS} } editor { ${ACTOR_FIELDS} }
      userContentEdits(first: 1) { totalCount nodes { editedAt editor { ${ACTOR_FIELDS} } } }
    }
  }
}`;

/** The same text, whatever its line endings. */
function sameText(a: string, b: string): boolean {
  return a.replaceAll("\r\n", "\n") === b.replaceAll("\r\n", "\n");
}

/**
 * Who last edited the body of `pull`, from a `pullRequest` node selected with
 * {@link BODY_EDITOR_QUERY}: the editor, null when nobody edited it, or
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
 * Reads who last edited the body of `pull`; the implementation of
 * `EditHistory.bodyEditor`. It costs one GraphQL request, and none when the
 * body has no line that could instruct, unless `anyText` asks all the same.
 *
 * Invariant: an answer that is refused, missing or incomplete is undefined.
 * A transient failure and a rate limit are thrown: the job then runs again
 * later, instead of going on without the instructions.
 */
export async function readBodyEditor(
  api: GitHubApi,
  pull: PullRequest,
  options: { readonly anyText?: boolean } = {},
): Promise<Actor | null | undefined> {
  if (options.anyText !== true && !hasInstructionLine(pull.body)) return undefined;
  try {
    const data = await api.graphql(BODY_EDITOR_QUERY, pullVariables(pull.ref), {
      repo: pull.ref.repo,
    });
    return bodyEditorOf(pullNode(data), pull);
  } catch (error) {
    if (isHostError(error) && error.retryClass === "fatal") return undefined;
    throw error;
  }
}
