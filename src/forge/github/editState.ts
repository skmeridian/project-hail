import type { EditState } from "../types.js";
import { at, optInt } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";

const WHAT = "GitHub response";

/** The GraphQL fields of a text and of who wrote and changed it; {@link editState} reads the last two. */
export const EDITED_TEXT = `author { ${ACTOR_FIELDS} } body lastEditedAt editor { ${ACTOR_FIELDS} }`;

/** Who changed a text last. A deleted editor is an edit without a name. */
export function editState(node: unknown): EditState {
  const editedAt = at(node, "lastEditedAt");
  if (editedAt === undefined) return {};
  return editedAt === null
    ? { edited: false }
    : { edited: true, lastEditor: graphqlActor(at(node, "editor")) };
}

/** The id of a review node, the same as the REST API's. Undefined when the node carries none. */
export function reviewIdOf(review: unknown): string | undefined {
  const full = at(review, "fullDatabaseId");
  return typeof full === "string" ? full : optInt(review, "databaseId", WHAT)?.toString();
}
