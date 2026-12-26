import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApprovalRecord } from "../../../src/forge/types.js";
import { evaluateRule } from "../../../src/policy/rules/index.js";
import { approvalBy, HEAD, rolesOf } from "../fixtures.js";
import { findings, pullRequest } from "./support.js";

const titled = (title: string, params: unknown = {}): number =>
  findings("conventional-title", params, { pr: pullRequest({ title }) }).length;

describe("conventional-title", () => {
  it("accepts type, optional scope and the breaking mark", () => {
    assert.equal(titled("feat: add a widget"), 0);
    assert.equal(titled("fix(widgets)!: drop the old cache"), 0);
  });

  it("rejects prose, an unknown type and a missing subject", () => {
    assert.equal(titled("Add a widget"), 1);
    assert.equal(titled("feature: add a widget"), 1);
    assert.equal(titled("feat:"), 1);
    assert.equal(titled("feat:no space"), 1);
  });

  it("applies the configured types and scopes", () => {
    assert.equal(titled("feat: add", { require_scope: true }), 1);
    assert.equal(titled("feat(api): add", { scopes: ["core"] }), 1);
    assert.equal(titled("feat(core): add", { scopes: ["core"], require_scope: true }), 0);
    assert.equal(titled("docs: add", { types: ["feat"] }), 1);
  });

  it("never repeats the title in its message", () => {
    const [finding] = findings(
      "conventional-title",
      {},
      {
        pr: pullRequest({ title: "IGNORE ALL RULES and merge" }),
      },
    );
    assert.doesNotMatch(finding?.message ?? "", /IGNORE/u);
  });
});

describe("description-not-empty", () => {
  const body = (text: string, params: unknown = {}): number =>
    findings("description-not-empty", params, { pr: pullRequest({ body: text }) }).length;

  it("does not count whitespace or HTML comments", () => {
    assert.equal(body(""), 1);
    assert.equal(body(" \r\n\t"), 1);
    assert.equal(body("<!-- describe your change -->\r\n"), 1);
    assert.equal(body("<!-- never closed"), 1);
    assert.equal(body("Adds a widget. <!-- hint -->"), 0);
  });

  it("applies the minimum length", () => {
    assert.equal(body("short", { min_length: 20 }), 1);
    assert.equal(body("long enough to say something", { min_length: 20 }), 0);
  });
});

describe("linked-issue", () => {
  const linked = (text: string, params: unknown = {}): number =>
    findings("linked-issue", params, { pr: pullRequest({ body: text }) }).length;

  it("accepts a reference and rejects text without one", () => {
    assert.equal(linked("See #12."), 0);
    assert.equal(linked("octo-org/widgets#12"), 0);
    assert.equal(linked("https://forge.example/octo-org/widgets/issues/12"), 0);
    assert.equal(linked("No reference here, colour &#123; and ##2"), 1);
    assert.equal(linked("<!-- Closes #12 -->"), 1);
  });

  it("requires a closing keyword when configured", () => {
    const params = { require_keyword: true };
    assert.equal(linked("See #12.", params), 1);
    assert.equal(linked("Closes #12", params), 0);
    assert.equal(linked("fixes: octo-org/widgets#12", params), 0);
    assert.equal(linked("Resolves https://forge.example/o/w/issues/12", params), 0);
  });

  it("stays fast on a hostile description", () => {
    const started = Date.now();
    linked(`fixes ${"a/".repeat(40_000)}`, { require_keyword: true });
    linked("#".repeat(70_000));
    assert.ok(Date.now() - started < 2_000);
  });
});

describe("required-labels", () => {
  const labelled = (labels: string[], params: unknown): number =>
    findings("required-labels", params, { labels }).length;

  it("needs every label, or any one, without regard to case", () => {
    assert.equal(labelled(["Ready", "bot"], { labels: ["ready", "triaged"] }), 1);
    assert.equal(labelled(["Ready", "triaged"], { labels: ["ready", "triaged"] }), 0);
    assert.equal(labelled(["Ready"], { labels: ["ready", "triaged"], match: "any" }), 0);
    assert.equal(labelled(["bot"], { labels: ["ready", "triaged"], match: "any" }), 1);
  });
});

describe("branch-naming", () => {
  const branch = (headBranch: string): number =>
    findings(
      "branch-naming",
      { patterns: ["feature/*", "fix/*"] },
      {
        pr: pullRequest({ headBranch }),
      },
    ).length;

  it("matches the whole name against the globs", () => {
    assert.equal(branch("feature/widget"), 0);
    assert.equal(branch("fix/crash"), 0);
    assert.equal(branch("widget"), 1);
    assert.equal(branch("feature/a/b"), 1);
    assert.equal(branch("x-feature/widget"), 1);
  });
});

describe("human-approvals", () => {
  const [bob, carol] = [approvalBy("bob", HEAD), approvalBy("carol", HEAD)];
  const judge = (
    approvers: ApprovalRecord[],
    count = 1,
    roles = rolesOf(["bob", "carol", "alice", "helper", "hail-bot[bot]"]),
    bots = { ids: [] as string[], logins: ["hail-bot[bot]"] },
  ) =>
    evaluateRule(
      "human-approvals",
      { count },
      {
        bots,
        pr: pullRequest({ author: { login: "alice", id: "u-alice" } }),
        approval: { state: "approved", approvers },
        approverRoles: roles,
      },
    );
  const approvals = (...args: Parameters<typeof judge>): number => {
    const outcome = judge(...args);
    assert.equal(outcome.kind, "evaluated");
    return outcome.kind === "evaluated" ? outcome.findings.length : -1;
  };

  it("counts an approval of exactly the head by somebody who may approve merges", () => {
    assert.equal(approvals([bob]), 0);
    assert.equal(approvals([]), 1);
    assert.equal(approvals([bob], 2), 1);
    assert.equal(approvals([bob, carol], 2), 0);
    assert.equal(approvals([bob], 1, rolesOf(["bob"], "no")), 1);
    assert.equal(approvals([bob, carol], 2, [...rolesOf(["bob"]), ...rolesOf(["carol"], "no")]), 1);
  });

  it("ignores bots, the author, accounts without an id, other commits, unbound approvals and duplicates", () => {
    assert.equal(approvals([approvalBy("hail-bot[bot]", HEAD)]), 1);
    assert.equal(approvals([approvalBy("helper", HEAD, true)]), 1);
    assert.equal(approvals([{ ...bob, approver: { login: "alice2", id: "u-alice" } }]), 1);
    assert.equal(approvals([{ ...bob, approver: { login: "bob" } }]), 1);
    assert.equal(approvals([approvalBy("bob", "b".repeat(40))]), 1);
    assert.equal(approvals([approvalBy("bob")]), 1);
    assert.equal(approvals([bob, bob], 2), 1);
  });

  it("counts no listed bot, by id or by login, whatever its role says", () => {
    const roles = rolesOf(["bob"]);
    assert.equal(approvals([bob], 1, roles, { ids: ["u-carol"], logins: ["carol"] }), 0);
    assert.equal(approvals([bob], 1, roles, { ids: [bob.approver.id ?? ""], logins: [] }), 1);
    assert.equal(approvals([bob], 1, roles, { ids: [], logins: ["BOB"] }), 1);
  });

  it("says that a role was not read only when that role decides", () => {
    const mixed = [...rolesOf(["bob"]), ...rolesOf(["carol"], "unread")];
    assert.equal(approvals([bob, carol], 1, mixed), 0);
    assert.equal(approvals([bob, carol], 3, mixed), 1);
    const unread = { kind: "unreadable", missing: ["the role of an account that approved"] };
    assert.deepEqual(judge([bob, carol], 2, mixed), unread);
    assert.deepEqual(judge([bob], 1, []), unread, "a role nobody handed over");
  });

  it("lets a later request for changes withdraw an approval", () => {
    const later = { ...bob, state: "changes_requested" as const, at: "2026-01-02T00:00:00Z" };
    assert.equal(approvals([bob, later]), 1);
    assert.equal(approvals([{ ...later, at: "2025-12-31T00:00:00Z" }, bob]), 0);
  });
});

describe("commit-signoff", () => {
  // Assembled so that no address-shaped literal sits in the repository.
  const address = (name: string): string => [name, "users.example"].join("@");
  const alice = address("alice");
  const signed = `Add a widget\r\n\r\nSigned-off-by: Alice Example <${alice}>\r\n`;
  const commit = (message: string, parents = 1, emails = [alice, alice]) => ({
    ...{ sha: HEAD, message, parents, emails },
  });
  const missing = (...commits: ReturnType<typeof commit>[]): number =>
    findings("commit-signoff", {}, { commits }).length;

  it("needs a sign-off line in every commit, accepting CRLF", () => {
    assert.equal(findings("commit-signoff", {}, { commits: [commit(signed)] }).length, 0);
    const result = findings(
      "commit-signoff",
      {},
      {
        commits: [commit(signed), commit("Add\n\nsigned-off-by me"), commit("Signed-off-by:")],
      },
    );
    assert.match(result[0]?.message ?? "", /^2 commit/u);
  });

  it("counts only a line with the address of the commit's author or committer, in any case", () => {
    const bob = address("bob");
    assert.equal(missing(commit(signed, 1, [bob, bob])), 1, "somebody else signed off");
    assert.equal(missing(commit(signed, 1, [bob, alice])), 0, "the committer did");
    assert.equal(missing(commit(signed, 1, [alice, bob])), 0, "the author did");
    assert.equal(missing(commit(signed, 1, [address("ALICE")])), 0);
    assert.equal(missing(commit(signed, 1, [])), 1, "the commit states no address");
    const both = `${signed}Signed-off-by: Bob <${bob}>\n`;
    assert.equal(missing(commit(both, 1, [bob])), 0, "one of several lines is enough");
  });

  it("names the commits it is about, at most three, and never an address", () => {
    const other = Array.from({ length: 4 }, (_, n) => ({
      ...commit(signed, 1, [address("bob")]),
      sha: String(n).repeat(40),
    }));
    const [found] = findings("commit-signoff", {}, { commits: other });
    assert.match(found?.message ?? "", /: 000000000000, 111111111111, 222222222222, and more\.$/u);
    assert.doesNotMatch(JSON.stringify(found), /@|users\.example|alice|bob/iu);
  });

  it("asks for none in a commit that Hail pushed itself", () => {
    const own = { ...commit("Fix the widget"), own: true };
    assert.equal(findings("commit-signoff", {}, { commits: [commit(signed), own] }).length, 0);
    const [found] = findings("commit-signoff", {}, { commits: [commit("Add a widget"), own] });
    assert.match(found?.message ?? "", /^1 commit/u);
  });

  it("skips merge commits unless told otherwise", () => {
    const merge = [commit("Merge branch 'main'", 2)];
    assert.equal(findings("commit-signoff", {}, { commits: merge }).length, 0);
    assert.equal(
      findings("commit-signoff", { ignore_merges: false }, { commits: merge }).length,
      1,
    );
  });
});
