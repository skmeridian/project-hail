import { hasInstructionLine } from "../../util/tags.js";
import type { Actor } from "../types.js";
import type { GitHubApi } from "./api.js";
import { at, optString, reqArray, reqInt, reqString } from "./json.js";
import type { JsonRecord } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";
import type { GitHubPullRequest } from "./types.js";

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
 * nothing about this one. Accounts are compared by id only. An edit by
 * anything but a user account, by an account that is gone or hidden, or one
 * on which GitHub's own fields disagree, is undefined.
 */
export function bodyEditorOf(node: JsonRecord, pull: GitHubPullRequest): Actor | null | undefined {
  if (!sameText(reqString(node, "body", WHAT), pull.body)) return undefined;
  const editedAt = optString(node, "lastEditedAt", WHAT);
  const editor = graphqlActor(at(node, "editor"));
  const edits = reqInt(node, "userContentEdits.totalCount", WHAT);
  const newest = reqArray(node, "userContentEdits.nodes", WHAT)[0];

  if (editedAt === undefined && editor === null && edits === 0 && newest === undefined) {
    const id = graphqlActor(at(node, "author"))?.id;
    return id !== undefined && id === pull.author.id ? null : undefined;
  }
  if (editedAt === undefined || editor?.id === undefined || newest === undefined) return undefined;
  if (at(node, "editor.__typename") !== "User") return undefined;
  const sameEdit =
    optString(newest, "editedAt", WHAT) === editedAt &&
    graphqlActor(at(newest, "editor"))?.id === editor.id;
  return sameEdit ? editor : undefined;
}

/**
 * Adds `bodyLastEditor` to a pull request that REST returned. It costs one
 * GraphQL request, so it asks only when the body has a line that could
 * instruct; for any other body the field stays absent.
 *
 * Invariant: never throws. A read that fails or comes back in part leaves
 * the field absent, and the body is then not trusted.
 */
export async function withBodyEditor(
  api: GitHubApi,
  pull: GitHubPullRequest,
  variables: Readonly<Record<string, unknown>>,
  nodeOf: (data: JsonRecord) => JsonRecord,
): Promise<GitHubPullRequest> {
  if (!hasInstructionLine(pull.body)) return pull;
  try {
    const data = await api.graphql(BODY_EDITOR_QUERY, variables, { repo: pull.ref.repo });
    const editor = bodyEditorOf(nodeOf(data), pull);
    return editor === undefined ? pull : { ...pull, bodyLastEditor: editor };
  } catch {
    return pull;
  }
}
