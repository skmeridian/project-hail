import assert from "node:assert/strict";
import { test } from "node:test";

import { graphqlActor, mapGraphqlComment, restActor } from "../../../src/forge/github/map.js";
import { commandAuthors } from "../../../src/forge/types.js";
import { commentNode } from "./restFixtures.js";

/** GitHub's public placeholder account for deleted users, in both APIs. */
const REST = { login: "ghost", id: 10137, type: "User" };
const GRAPHQL = { __typename: "User", login: "ghost", databaseId: 10137 };

test("GitHub's placeholder is no account, told by its id and not by its name", () => {
  assert.deepEqual(restActor(REST), restActor(null));
  assert.equal(restActor(REST).id, undefined);
  assert.deepEqual(restActor({ ...REST, login: "renamed" }), restActor(null));
  assert.equal(graphqlActor(GRAPHQL), null);

  const namesake = { login: "ghost", id: "7", isBot: false };
  assert.deepEqual(restActor({ ...REST, id: 7 }), namesake);
  assert.deepEqual(graphqlActor({ ...GRAPHQL, databaseId: 7 }), namesake);
});

test("an edit by the placeholder is still an edit, so the comment is never a command", () => {
  const comment = mapGraphqlComment(commentNode({ editor: GRAPHQL }));
  assert.equal(comment.edited, true);
  assert.equal(comment.lastEditor, null);
  assert.equal(commandAuthors(comment), null);
});
