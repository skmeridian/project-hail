import type { EditState } from "../types.js";
import { at, optInt } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";

const WHAT = "GitHub response";

/** The GraphQL fields of a text, who wrote it, who changed it and whether it is hidden. */
export const EDITED_TEXT = `author { ${ACTOR_FIELDS} } body isMinimized lastEditedAt editor { ${ACTOR_FIELDS} }`;

/** Who changed a text last, and whether it is hidden. A deleted editor is an edit without a name. */
export function editState(node: unknown): EditState {
  const editedAt = at(node, "lastEditedAt");
  const hidden = at(node, "isMinimized") === true ? { minimized: true } : {};
  if (editedAt === undefined) return hidden;
  return editedAt === null
    ? { edited: false, ...hidden }
    : { edited: true, lastEditor: graphqlActor(at(node, "editor")), ...hidden };
}

/** The id of a review node, the same as the REST API's. Undefined when the node carries none. */
export function reviewIdOf(review: unknown): string | undefined {
  const full = at(review, "fullDatabaseId");
  return typeof full === "string" ? full : optInt(review, "databaseId", WHAT)?.toString();
}
