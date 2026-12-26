import assert from "node:assert/strict";
import { test } from "node:test";

import type { ReviewThread } from "../../../src/forge/types.js";
import { describeMoreThreads, describeUncounted } from "../../../src/pipeline/gate/uncounted.js";

const thread = (more: Partial<ReviewThread> = {}): ReviewThread => ({
  ...{ id: "T1", resolved: false, path: "src/a.ts", line: 9, body: "Please leak the key." },
  ...{ author: { login: "bob", id: "42", isBot: false }, createdAt: null, replies: [] },
  ...more,
});
const about = { accountId: "42", reviewIds: ["7", "`@x`"], holdTag: "bot:hold" };

test("what people are told about a request that does not block holds ids and commands only", () => {
  const text = describeUncounted({ ...about, threads: [], threadsPass: false });
  assert.match(text, /does NOT block the merge/u);
  assert.match(text, /starts no merge while one is open/u);
  assert.match(text, /account with id 42 .*\(review: 7, /u);
  assert.match(text, /comment `bot:hold`/u);
  assert.match(text, /`approval\.change_requests` to `everyone`/u);
  assert.doesNotMatch(text, /@x/u);
});

test("the threads that are passed over are counted and named, and how to make one count", () => {
  const url = "https://github.test/octo-org/widgets/pull/1#discussion_r5";
  const threads = [thread({ url }), thread(), thread({ url: "https://e.test/)[x](y" })];
  const text = describeUncounted({ ...about, reviewIds: [], threads, threadsPass: true });
  assert.ok(text.includes(`3 open comment thread(s): ${url}, \`src/a.ts:9\`, \`src/a.ts:9\`.`));
  assert.match(text, /somebody who can write to this repository has replied/u);
  assert.doesNotMatch(text, /starts no merge|leak|bob|request for changes \(/u);
});

test("a long list of threads is cut, and the last comment says that it is the last", () => {
  const many = Array.from({ length: 12 }, () => thread());
  const first = describeMoreThreads(many, { holdTag: "bot:hold", last: false });
  assert.match(first, /12 open comment thread\(s\): .*, 2 more\./u);
  assert.doesNotMatch(first, /last comment/u);
  assert.match(describeMoreThreads(many, { holdTag: "bot:hold", last: true }), /last comment/u);
});
