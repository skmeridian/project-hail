import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GateRefusedError, createFetchGate } from "../../../scripts/live-check/fetchGate.js";
import type { FetchFn } from "../../../src/forge/transport.js";

const API = "https://api.github.com";
const REPO = `${API}/repos/octo-org/widgets-testbed`;

function setup() {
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
