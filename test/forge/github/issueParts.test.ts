import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi } from "../../../src/forge/github/api.js";
import { OWN_ISSUE_PAGES, createGitHubIssueParts } from "../../../src/forge/github/issueParts.js";
import { UNPACED } from "../../../src/forge/github/pacing.js";
import { WriteOutcomeUnknown } from "../../../src/forge/transport.js";
import { HostError } from "../../../src/forge/types.js";
import type { Actor, HttpRequest, RepoRef } from "../../../src/forge/types.js";
import { API, StubTransport } from "./stubTransport.js";

const repo: RepoRef = { forgeId: "github", slug: "octo-org/widgets" };
const marker = "hail-part.7";
const comment = `<!-- ${marker} -->`;
const parent = "/repos/octo-org/widgets/issues/7";
const child = "/repos/octo-org/widgets/issues/8";
const list = /\/repos\/octo-org\/widgets\/issues\?/u;
const since = new Date("2026-12-01T00:00:00.000Z");
const me: Actor = { login: "hail-bot", id: "4242", isBot: true };

function parts(transport: StubTransport, maxPages?: number, actor: Actor = me) {
  return createGitHubIssueParts(
    new GitHubApi({
      transport,
      apiUrl: API,
      ...(maxPages === undefined ? {} : { maxPages }),
    }),
    UNPACED,
    { whoami: () => Promise.resolve(actor) },
  );
}

function row(
  number: number,
  body: string | null,
  createdAt = "2026-12-02T00:00:00.000Z",
  id = 4242,
) {
  return {
    number,
    body,
    created_at: createdAt,
    user: { id, login: "hail-bot[bot]" },
  };
}

function draft(patch: Partial<{ title: string; body: string; since: Date }> = {}) {
  return { title: "Part", body: "Text", marker, since, ...patch };
}

function bodyOf(request: HttpRequest): Record<string, unknown> {
  const body = request.body;
  assert.ok(body !== null && typeof body === "object" && !Array.isArray(body));
  return body as Record<string, unknown>;
}

describe("GitHub issue parts", () => {
  it("lists Hail's own issues and ignores a marker copied by someone else", async () => {
    const seen: unknown[][] = [];
    const transport = new StubTransport();
    transport.on("GET", list, { json: [row(9, comment, "2026-12-02T00:00:00.000Z", 99)] });
    transport.on("POST", "/repos/octo-org/widgets/issues", { json: { number: 12 } });
    const host = createGitHubIssueParts(new GitHubApi({ transport, apiUrl: API }), UNPACED, {
      whoami: (...args) => {
        seen.push(args);
        return Promise.resolve(me);
      },
    });
    assert.deepEqual(await host.findByMarker(repo, marker, since), { outcome: "none" });
    assert.deepEqual(seen, [["bot", repo]]);
    assert.equal(
      transport.calls[0],
      "GET /repos/octo-org/widgets/issues?creator=hail-bot%5Bbot%5D&state=all&sort=created&direction=desc&per_page=100",
    );
    assert.equal(
      transport.calls.some((call) => call.includes("/search/issues")),
      false,
    );
    assert.deepEqual(await host.create(repo, draft()), {
      number: 12,
      duplicate: false,
      otherNumber: null,
      reason: null,
    });
    assert.equal(transport.writes.length, 1);

    const user = new StubTransport();
    user.on("GET", list, { json: [] });
    await parts(user, undefined, { login: "alice", id: "7", isBot: false }).findByMarker(
      repo,
      marker,
      since,
    );
    assert.match(user.calls[0] ?? "", /creator=alice&/u);
    assert.equal((user.calls[0] ?? "").includes("%5Bbot%5D"), false);

    const spelled = new StubTransport();
    spelled.on("GET", list, { json: [] });
    await parts(spelled, undefined, {
      login: "hail-bot[bot]",
      id: "4242",
      isBot: true,
    }).findByMarker(repo, marker, since);
    assert.match(spelled.calls[0] ?? "", /creator=hail-bot%5Bbot%5D&/u);
    assert.equal((spelled.calls[0] ?? "").includes("%5Bbot%5D%5Bbot%5D"), false);
  });

  it("takes the lowest of Hail's own issues, and does not post again", async () => {
    const transport = new StubTransport();
    transport.on("GET", list, {
      json: [
        row(9, comment),
        row(4, comment, "2026-12-01T12:00:00.000Z"),
        { ...row(3, comment), pull_request: {} },
      ],
    });
    assert.deepEqual(await parts(transport).findByMarker(repo, marker, since), {
      outcome: "found",
      number: 4,
      duplicate: true,
      otherNumber: 9,
    });
    assert.deepEqual(await parts(transport).create(repo, draft()), {
      number: 4,
      duplicate: true,
      otherNumber: 9,
      reason: "duplicate-part-9",
    });
    assert.equal(transport.writes.length, 0);
  });

  it("uses a ten minute overlap because created_at has second precision", async () => {
    const at = "2026-12-01T00:00:00.500Z";
    const boundary = new StubTransport();
    boundary.on("GET", list, {
      json: [row(9, comment, at), row(4, comment, "2026-12-01T00:00:00.499Z")],
    });
    assert.deepEqual(await parts(boundary).findByMarker(repo, marker, new Date(at)), {
      outcome: "found",
      number: 4,
      duplicate: true,
      otherNumber: 9,
    });
    assert.equal(boundary.calls.length, 1);
    assert.equal((boundary.calls[0] ?? "").includes("since="), false);
  });

  it("treats an unfinished list as unknown and does not post", async () => {
    const transport = new StubTransport();
    transport.on("GET", list, (_request, call) => {
      assert.ok(call <= OWN_ISSUE_PAGES);
      return {
        json: [row(9, comment)],
        headers: {
          link: `<${API}/repos/octo-org/widgets/issues?page=${String(call + 1)}>; rel="next"`,
        },
      };
    });
    assert.deepEqual(await parts(transport).findByMarker(repo, marker, since), {
      outcome: "unknown",
    });
    assert.equal(transport.calls.length, OWN_ISSUE_PAGES);
    const creating = new StubTransport();
    creating.on("GET", list, {
      json: [row(9, comment)],
      headers: { link: `<${API}/repos/octo-org/widgets/issues?page=2>; rel="next"` },
    });
    await assert.rejects(parts(creating).create(repo, draft()), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "truncated");
      return true;
    });
    assert.equal(creating.writes.length, 0);
  });

  it("does not list when Hail's own account id was not read", async () => {
    const transport = new StubTransport();
    const host = parts(transport, undefined, { login: "hail-bot", isBot: true });
    assert.deepEqual(await host.findByMarker(repo, marker, since), { outcome: "unknown" });
    assert.equal(transport.calls.length, 0);
    await assert.rejects(host.create(repo, draft()), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "truncated");
      return true;
    });
    assert.equal(transport.writes.length, 0);
  });

  it("creates an issue once, and finds it again after an unknown post", async () => {
    const created = new StubTransport();
    created.on("GET", list, { json: [] });
    created.on("POST", "/repos/octo-org/widgets/issues", { json: { number: 8 } });
    assert.deepEqual(await parts(created).create(repo, draft()), {
      number: 8,
      duplicate: false,
      otherNumber: null,
      reason: null,
    });
    const posted = created.writes[0];
    assert.ok(posted !== undefined);
    const sent = bodyOf(posted);
    assert.equal(sent["title"], "Part");
    assert.equal(typeof sent["body"], "string");
    assert.ok(String(sent["body"]).includes(comment));

    const lost = new StubTransport();
    lost.on("GET", list, (_request, call) =>
      call === 1 ? { json: [] } : { json: [row(8, comment)] },
    );
    lost.on("POST", "/repos/octo-org/widgets/issues", new WriteOutcomeUnknown("lost"));
    assert.deepEqual(await parts(lost).create(repo, draft({ body: comment })), {
      number: 8,
      duplicate: false,
      otherNumber: null,
      reason: null,
    });
    assert.equal(lost.writes.length, 1);

    const stillLost = new StubTransport();
    stillLost.on("GET", list, (_request, call) =>
      call === 1
        ? { json: [] }
        : {
            json: [row(8, comment)],
            headers: { link: `<${API}/repos/octo-org/widgets/issues?page=2>; rel="next"` },
          },
    );
    stillLost.on("POST", "/repos/octo-org/widgets/issues", new WriteOutcomeUnknown("lost"));
    await assert.rejects(
      parts(stillLost).create(repo, draft()),
      (err: unknown) => err instanceof WriteOutcomeUnknown,
    );
    assert.equal(stillLost.writes.length, 1);

    const empty = new StubTransport();
    empty.on("GET", list, { json: [] });
    await assert.rejects(parts(empty).create(repo, draft({ title: "" })), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "validation");
      return true;
    });
    assert.equal(empty.calls.length, 0);
  });

  it("links with sub-issues, and reports a missing route without editing the parent", async () => {
    const linked = new StubTransport();
    linked.on("GET", parent, { json: { number: 7, body: "Hello" } });
    linked.on("GET", child, { json: { id: 200, number: 8 } });
    linked.on("GET", `${parent}/sub_issues?per_page=100`, { json: [] });
    linked.on("POST", `${parent}/sub_issues`, { json: {} });
    assert.deepEqual(await parts(linked).link(repo, 7, 8), { outcome: "linked" });
    const post = linked.writes[0];
    assert.ok(post !== undefined);
    assert.equal(bodyOf(post)["sub_issue_id"], 200);

    const already = new StubTransport();
    already.on("GET", parent, { json: { number: 7, body: "" } });
    already.on("GET", child, { json: { id: 200, number: 8 } });
    already.on("GET", `${parent}/sub_issues?per_page=100`, { json: [{ number: 8, id: 200 }] });
    assert.deepEqual(await parts(already).link(repo, 7, 8), { outcome: "linked" });
    assert.equal(already.writes.length, 0);

    const absent = new StubTransport();
    absent.on("GET", parent, { json: { number: 7, body: "Hello" } });
    absent.on("GET", child, { json: { id: 200, number: 8 } });
    absent.on("GET", /\/sub_issues/u, new HostError("not_found", "absent"));
    assert.deepEqual(await parts(absent).link(repo, 7, 8), { outcome: "not-linked" });
    assert.equal(absent.writes.length, 0);

    const listed = new StubTransport();
    const block = "<!-- hail-parts -->\n- #8\n<!-- /hail-parts -->";
    listed.on("GET", parent, { json: { number: 7, body: block } });
    listed.on("GET", child, { json: { id: 200, number: 8 } });
    listed.on("GET", /\/sub_issues/u, new HostError("not_found", "absent"));
    assert.deepEqual(await parts(listed).link(repo, 7, 8), { outcome: "not-linked" });
    assert.equal(listed.writes.length, 0);

    const broken = new StubTransport();
    broken.on("GET", parent, { json: { number: 7, body: "<!-- hail-parts -->\nnope" } });
    broken.on("GET", child, { json: { id: 200, number: 8 } });
    broken.on("GET", /\/sub_issues/u, new HostError("not_found", "absent"));
    assert.deepEqual(await parts(broken).link(repo, 7, 8), { outcome: "not-linked" });
    assert.equal(broken.writes.length, 0);

    const missing = new StubTransport();
    missing.on("GET", parent, new HostError("not_found", "gone"));
    await assert.rejects(parts(missing).link(repo, 7, 8), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "not_found");
      return true;
    });
    assert.equal(missing.calls.length, 1);

    const postedMissing = new StubTransport();
    postedMissing.on("GET", parent, { json: { number: 7, body: "Hello" } });
    postedMissing.on("GET", child, { json: { id: 200, number: 8 } });
    postedMissing.on("GET", `${parent}/sub_issues?per_page=100`, { json: [] });
    postedMissing.on("POST", `${parent}/sub_issues`, new HostError("not_found", "no"));
    await assert.rejects(parts(postedMissing).link(repo, 7, 8), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "not_found");
      return true;
    });

    const cut = new StubTransport();
    cut.on("GET", parent, { json: { number: 7, body: "Hello" } });
    cut.on("GET", child, { json: { id: 200, number: 8 } });
    cut.on("GET", /\/sub_issues/u, {
      json: [],
      headers: { link: `<${API}${parent}/sub_issues?page=2>; rel="next"` },
    });
    await assert.rejects(parts(cut, 1).link(repo, 7, 8), (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.kind, "truncated");
      return true;
    });
    assert.equal(cut.writes.length, 0);

    const postedUnknown = new StubTransport();
    postedUnknown.on("GET", parent, { json: { number: 7, body: "Hello" } });
    postedUnknown.on("GET", child, { json: { id: 200, number: 8 } });
    postedUnknown.on("GET", `${parent}/sub_issues?per_page=100`, { json: [] });
    postedUnknown.on("POST", `${parent}/sub_issues`, new WriteOutcomeUnknown("lost"));
    await assert.rejects(parts(postedUnknown).link(repo, 7, 8), WriteOutcomeUnknown);
    assert.equal(
      postedUnknown.requests.some((request) => request.method === "PATCH"),
      false,
    );
  });

  it("reads an issue before closing it, and marks the close completed", async () => {
    const open = new StubTransport();
    open.on("GET", child, { json: { number: 8, state: "open" } });
    open.on("PATCH", child, { json: {} });
    await parts(open).close(repo, 8);
    const patch = open.writes[0];
    assert.ok(patch !== undefined);
    assert.deepEqual(bodyOf(patch), { state: "closed", state_reason: "completed" });

    const closed = new StubTransport();
    closed.on("GET", child, {
      json: { number: 8, state: "closed", state_reason: "not_planned" },
    });
    await parts(closed).close(repo, 8);
    assert.equal(closed.writes.length, 0);
  });
});
