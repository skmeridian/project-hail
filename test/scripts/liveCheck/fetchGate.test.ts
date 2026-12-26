import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { GateRefusedError, createFetchGate } from "../../../scripts/live-check/fetchGate.js";
import { isListedMutation } from "../../../scripts/live-check/writeRules.js";
import type { FetchFn } from "../../../src/forge/transport.js";

const API = "https://api.github.com";
const REPO = `${API}/repos/octo-org/widgets-testbed`;

function setup(writes = false) {
  const sent: { url: string; redirect: string }[] = [];
  const fetch: FetchFn = (url, init) => {
    sent.push({ url, redirect: init.redirect });
    return Promise.resolve({
      status: 200,
      headers: { forEach: () => undefined },
      text: () => Promise.resolve(""),
    });
  };
  const gate = createFetchGate(fetch, "octo-org/widgets-testbed");
  if (writes) gate.openWrites();
  const send = (method: string, url: string, body?: object) =>
    gate.fetch(url, {
      ...{ method, headers: {}, redirect: "follow" as const },
      signal: AbortSignal.timeout(1_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { gate, sent, send };
}

const token = (repositories?: string[]): object => ({ repositories, permissions: {} });
const about = (owner: string, name: string): object => ({
  query: "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }",
  variables: { owner, name },
});

describe("live check: the gate before the network", () => {
  it("lets reads of the repository out, and never follows a redirect", async () => {
    const { send, sent } = setup();
    await send("GET", REPO);
    await send("GET", `${REPO}/pulls?state=all`);
    await send("GET", `${API}/repos/Octo-Org/Widgets-Testbed/installation`);
    await send("POST", `${API}/graphql`, about("Octo-Org", "widgets-testbed"));
    await send("POST", `${API}/graphql`, { query: "query { viewer { login } }" });
    await send("POST", `${API}/app/installations/7/access_tokens`, token(["widgets-testbed"]));
    assert.equal(sent.length, 6);
    assert.ok(sent.every(({ redirect }) => redirect === "manual"));
  });

  const refused: [string, string, string, object?][] = [
    ["another repository", "GET", `${API}/repos/octo-org/widgets`],
    ["a longer name", "GET", `${REPO}-2/pulls`],
    ["a way up in the path", "GET", `${REPO}/../widgets`],
    ["an encoded way up in the path", "GET", `${REPO}/x%2F..%2F..%2Fwidgets`],
    ["the list of the installation's repositories", "GET", `${API}/installation/repositories`],
    ["another host", "GET", "https://forge.example/repos/octo-org/widgets-testbed"],
    ["a comment", "POST", `${REPO}/issues/1/comments`, { body: "x" }],
    ["a merge", "PUT", `${REPO}/pulls/1/merge`, {}],
    ["a deletion", "DELETE", `${REPO}/git/refs/heads/live-check/a`],
    ["a mutation", "POST", `${API}/graphql`, { query: "mutation { x }" }],
    [
      "a mutation behind a query",
      "POST",
      `${API}/graphql`,
      { query: "query { a } mutation { x }" },
    ],
    ["a query about another repository", "POST", `${API}/graphql`, about("octo-org", "widgets")],
    ["a query without a body", "POST", `${API}/graphql`],
    ["a token for all repositories", "POST", `${API}/app/installations/7/access_tokens`, token()],
    [
      "a token for two repositories",
      "POST",
      `${API}/app/installations/7/access_tokens`,
      token(["widgets-testbed", "widgets"]),
    ],
  ];
  for (const [what, method, url, body] of refused) {
    it(`refuses ${what} before it is sent`, async () => {
      const { gate, send, sent } = setup();
      await assert.rejects(send(method, url, body), GateRefusedError);
      assert.deepEqual(sent, []);
      assert.equal(gate.refused.length, 1);
      assert.doesNotMatch(gate.refused[0] ?? "", /octo|https/u);
    });
  }

  it("follows the code host's links by id only for the repository it was told", async () => {
    const { gate, send, sent } = setup();
    await assert.rejects(send("GET", `${API}/repositories/5001/tags?page=2`), GateRefusedError);
    gate.pin(5001);
    await send("GET", `${API}/repositories/5001/tags?page=2`);
    await assert.rejects(send("GET", `${API}/repositories/50012/tags`), GateRefusedError);
    assert.equal(sent.length, 1);
  });
});

describe("live check: the writes the gate lets out", () => {
  const own = "live-check/r1/head";
  const pull = { title: "Live check: x", body: "", head: own, base: "live-check/r1/base" };
  const ready =
    "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { x } }";
  const listed: [string, string, object?][] = [
    ["POST", "/git/refs", { ref: `refs/heads/${own}`, sha: "a" }],
    ["PUT", `/contents/${own}.txt`, { branch: own, content: "" }],
    ["PUT", "/contents/live-check/queue.txt", { branch: own, content: "", sha: "a".repeat(40) }],
    ["DELETE", `/git/refs/heads/${own}`],
    ["POST", "/pulls", pull],
    ["POST", "/pulls", { ...pull, base: "live-check-rules" }],
    ["POST", `/statuses/${"a".repeat(40)}`, { state: "success", context: "live-check" }],
    ["PATCH", "/pulls/1", { title: "x" }],
    ["PUT", "/pulls/1/merge", { sha: "a".repeat(40) }],
    ["PUT", "/pulls/1/update-branch", { expected_head_sha: "a".repeat(40) }],
    ["POST", "/pulls/1/comments", {}],
    ["POST", "/pulls/1/reviews", {}],
    ["POST", "/issues/1/comments", {}],
    ["DELETE", "/issues/comments/1"],
    ["POST", "/issues/1/labels", { labels: ["live-check/r1"] }],
    ["DELETE", "/issues/1/labels/live-check%2Fr1"],
    ["POST", "/labels", { name: "live-check/r1" }],
  ];
  it("are the listed ones, and only when writing was asked for", async () => {
    for (const [method, path, body] of listed) {
      await setup(true).send(method, `${REPO}${path}`, body);
      await assert.rejects(setup().send(method, `${REPO}${path}`, body), GateRefusedError);
    }
    await setup(true).send("POST", `${API}/graphql`, { query: ready });
    await assert.rejects(setup().send("POST", `${API}/graphql`, { query: ready }));
  });

  const RULES = "live-check-rules";
  const others: [string, string, string, object?][] = [
    ["a new branch with a foreign name", "POST", "/git/refs", { ref: "refs/heads/main" }],
    ["a tag", "POST", "/git/refs", { ref: "refs/tags/live-check/r1" }],
    ["a file on the default branch", "PUT", `/contents/${own}.txt`, { branch: "main" }],
    ["a file without a branch, which is the default one", "PUT", `/contents/${own}.txt`, {}],
    ["a workflow file", "PUT", "/contents/.github/workflows/a.txt", { branch: own }],
    ["the deletion of the default branch", "DELETE", "/git/refs/heads/main"],
    ["the deletion of the protected branch", "DELETE", "/git/refs/heads/live-check-rules"],
    ["the deletion of all its branches at once", "DELETE", "/git/refs/heads/live-check/"],
    ["a moved branch", "PATCH", `/git/refs/heads/${own}`, { sha: "a", force: true }],
    ["a pull request into the default branch", "POST", "/pulls", { ...pull, base: "main" }],
    ["a pull request from a fork", "POST", "/pulls", { ...pull, head: `mallory:${own}` }],
    ["a new base that is the default branch", "PATCH", "/pulls/1", { base: "main" }],
    ["a pull request from the prepared branch", "POST", "/pulls", { ...pull, head: RULES }],
    ["the prepared branch as a new base", "PATCH", "/pulls/1", { base: RULES }],
    ["a file on the prepared branch", "PUT", `/contents/${own}.txt`, { branch: RULES }],
    ["another check", "POST", `/statuses/${"a".repeat(40)}`, { context: "ci" }],
    ["a check on a name", "POST", "/statuses/main", { context: "live-check" }],
    ["a foreign label", "POST", "/issues/1/labels", { labels: ["live-check/r1", "bug"] }],
    ["the deletion of a foreign label", "DELETE", "/labels/bug"],
    ["the deletion of the repository", "DELETE", ""],
    ["a change of its settings", "PATCH", "", { private: false }],
    ["a merge that names no commit", "PUT", "/pulls/1/merge", {}],
    ["an update that names no commit", "PUT", "/pulls/1/update-branch", {}],
  ];
  for (const [what, method, path, body] of others) {
    it(`are not ${what}`, async () => {
      const { send, sent } = setup(true);
      await assert.rejects(send(method, `${REPO}${path}`, body), GateRefusedError);
      assert.deepEqual(sent, []);
    });
  }

  it("are none elsewhere, no other mutation and no second one behind a listed one", async () => {
    const { send, sent } = setup(true);
    const elsewhere = `${API}/repos/octo-org/widgets/issues/1/comments`;
    await assert.rejects(send("POST", elsewhere, {}), GateRefusedError);
    for (const query of [
      ready.replace("markPullRequestReadyForReview", "deleteRef"),
      ready.replace(/ \}$/u, " deleteRef(input: { refId: $id }) { x } }"),
      ready.replace(/ \}$/u, " deleteRef(input: $input) { x } }"),
      `${ready} ${ready.replace("mutation(", "mutation b(")}`,
    ]) {
      await assert.rejects(send("POST", `${API}/graphql`, { query }), GateRefusedError);
    }
    assert.deepEqual(sent, []);
  });
});

describe("live check: the mutations of the adapter", () => {
  it("pass the gate", async () => {
    const passed: string[] = [];
    for (const file of ["pullWrites", "threads", "mergeQueue"]) {
      const source = await readFile(`src/forge/github/${file}.ts`, "utf8");
      for (const [, query = ""] of source.matchAll(/`(mutation[^`]*)`/gu)) {
        assert.ok(isListedMutation(query, { head: "a".repeat(40) }), query);
        passed.push(/\{\s*(\w+)/u.exec(query)?.[1] ?? "");
      }
    }
    assert.equal(passed.length, 8, passed.join(", "));
  });

  it("put nothing in the queue without naming the commit", async () => {
    const source = await readFile("src/forge/github/mergeQueue.ts", "utf8");
    const query = /`(mutation[^`]*enqueue[^`]*)`/u.exec(source)?.[1] ?? "";
    assert.equal(isListedMutation(query, { head: "a".repeat(40) }), true);
    for (const variables of [{}, { head: "main" }, { head: "a".repeat(12) }]) {
      assert.equal(isListedMutation(query, variables), false);
    }
    const without = query.replace(", expectedHeadOid: $head", "");
    assert.notEqual(without, query);
    assert.equal(isListedMutation(without, { head: "a".repeat(40) }), false);
  });

  it("delete a branch only under the prefix, at a commit that is named", async () => {
    const source = await readFile("src/forge/github/repo.ts", "utf8");
    const query = /`(mutation[^`]*updateRefs[^`]*)`/u.exec(source)?.[1] ?? "";
    const good = {
      ...{ repo: "R_1", name: "refs/heads/live-check/r1/head" },
      ...{ expected: "a".repeat(40), zero: "0".repeat(40) },
    };
    assert.equal(isListedMutation(query, good), true);
    for (const change of [
      { name: "refs/heads/main" },
      { name: "refs/heads/live-check-rules" },
      { name: "refs/tags/live-check/r1" },
      { expected: undefined },
      { zero: "b".repeat(40) },
    ]) {
      assert.equal(isListedMutation(query, { ...good, ...change }), false, JSON.stringify(change));
    }
    const two = query.replace("}]", "}, { name: $other, afterOid: $zero }]");
    assert.equal(isListedMutation(two, good), false);
  });
});
