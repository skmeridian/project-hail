import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited } from "../../../src/forge/types.js";
import { setup } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";
import type { StubReply } from "./stubTransport.js";

const RULES = `${R}/rules/branches/main?per_page=100`;
const BRANCH = `${R}/branches/main`;

const rule = (...checks: unknown[]): unknown => ({
  type: "required_status_checks",
  ruleset_id: 11,
  parameters: { strict_required_status_checks_policy: false, required_status_checks: checks },
});
const classic = (checks: readonly { context: string; app_id: number | null }[]): unknown => ({
  name: "main",
  protected: true,
  protection: {
    enabled: true,
    required_status_checks: {
      enforcement_level: "non_admins",
      contexts: checks.map((check) => check.context),
      checks,
    },
  },
});
const OPEN = { name: "main", protected: false, protection: { enabled: false } };
const CLASSIC = { rules: "classic branch protection", permission: "Contents: read" };
const RULESETS = { rules: "rulesets", permission: "Metadata: read" };
const forbidden = new HostError("forbidden", "refused", 403);

function read(branch: StubReply | Error, rules: StubReply | Error, admin?: boolean) {
  const { transport, host } = setup();
  transport.on("GET", BRANCH, branch).on("GET", RULES, rules);
  transport.on("GET", R, { json: admin === undefined ? {} : { permissions: { admin } } });
  return { transport, answer: host.checks.requiredFor(repo, "main") };
}

describe("the checks GitHub requires for a base branch", () => {
  it("joins classic protection and rulesets, with the App where one is named", async () => {
    const { transport, answer } = read(
      {
        json: classic([
          { context: "build", app_id: 15368 },
          { context: "lint", app_id: null },
          { context: "docs", app_id: -1 },
        ]),
      },
      {
        json: [{ type: "deletion" }, rule({ context: "audit", integration_id: 42 }), rule()],
      },
    );
    assert.deepEqual(await answer, {
      checks: [
        { name: "build", sourceId: "app:15368" },
        { name: "lint" },
        { name: "docs" },
        { name: "audit", sourceId: "app:42" },
      ],
      unread: null,
      unevaluated: [],
      leftToHost: null,
    });
    assert.deepEqual(transport.calls, [`GET ${BRANCH}`, `GET ${RULES}`], "two reads, no write");
  });

  it("keeps a name that only the older `contexts` list carries", async () => {
    const json = {
      protected: true,
      protection: { enabled: true, required_status_checks: { contexts: ["build"], checks: [] } },
    };
    assert.deepEqual((await read({ json }, { json: [] }).answer).checks, [{ name: "build" }]);
  });

  it("requires nothing only when GitHub says so", async () => {
    const off = { enforcement_level: "off", contexts: [], checks: [] };
    for (const json of [
      OPEN,
      { protected: true, protection: { enabled: false, required_status_checks: off } },
      { protected: true, protection: { enabled: true, required_status_checks: off } },
      { protected: true, protection: { enabled: true } },
    ]) {
      const { answer } = read({ json }, { json: [] });
      assert.deepEqual(await answer, {
        checks: [],
        unread: null,
        unevaluated: [],
        leftToHost: null,
      });
    }
  });

  it("names the part it could not read and keeps the other", async () => {
    const seen = { json: [rule({ context: "audit" })] };
    for (const refused of [
      forbidden,
      new HostError("not_found", "hidden", 404),
      { json: { protected: true } },
      { json: { protected: true, protection: { enabled: true, required_status_checks: {} } } },
    ]) {
      const answer = await read(refused, seen).answer;
      assert.deepEqual(answer.checks, [{ name: "audit" }]);
      assert.deepEqual(answer.unread, { parts: [CLASSIC], mayBypass: null });
    }
    const other = await read({ json: OPEN }, forbidden).answer;
    assert.deepEqual(other.unread, { parts: [RULESETS], mayBypass: null });
  });

  it("says that an administrator may bypass what could not be read", async () => {
    assert.equal((await read(forbidden, { json: [] }, true).answer).unread?.mayBypass, true);
    // An App reports no administrator right; that never proves that it is bound by the rules.
    for (const admin of [false, undefined]) {
      const { unread } = await read({ json: OPEN }, forbidden, admin).answer;
      assert.deepEqual(unread, { parts: [RULESETS], mayBypass: null });
    }
  });

  it("throws what passes by itself, so that the caller tries again", async () => {
    const limited = new RateLimited("later", "primary", new Date(0));
    for (const passing of [new HostError("transient", "cut off"), limited]) {
      await assert.rejects(read(passing, { json: [] }).answer, passing);
      await assert.rejects(read(forbidden, passing).answer, passing, "also beside a refusal");
    }
  });

  it("names a required workflow and a type of rule it does not know, and nothing else", async () => {
    const file = { path: ".github/workflows/scan.yml", repository_id: 77, ref: "refs/heads/main" };
    const json = [
      { type: "workflows", parameters: { workflows: [file] } },
      { type: "invented_rule" },
      ...[{ type: "deletion" }, { type: "copilot_code_review" }, { type: "repository_transfer" }],
      rule({ context: "audit" }),
    ];
    assert.deepEqual(await read({ json: OPEN }, { json }).answer, {
      checks: [{ name: "audit" }],
      unread: null,
      unevaluated: [
        { kind: "workflow", name: ".github/workflows/scan.yml in repository 77" },
        { kind: "unknown", name: "invented_rule" },
      ],
      leftToHost: null,
    });
  });

  it("counts a workflow rule in a surprising shape as not read", async () => {
    for (const parameters of [undefined, { workflows: [{ path: "x.yml" }] }]) {
      const answer = await read({ json: OPEN }, { json: [{ type: "workflows", parameters }] })
        .answer;
      assert.deepEqual(answer.unread?.parts, [RULESETS]);
    }
  });

  it("addresses a branch name with a slash as one path segment", async () => {
    const { transport, host } = setup();
    transport
      .on("GET", `${R}/branches/release%2F1`, { json: OPEN })
      .on("GET", `${R}/rules/branches/release%2F1?per_page=100`, { json: [] });
    assert.equal((await host.checks.requiredFor(repo, "release/1")).unread, null);
  });
});

describe("rules about a merge that Hail leaves to GitHub", () => {
  const SET = (id: number) => `${R}/rulesets/${String(id)}`;
  const from = (id: number | undefined, type = "pull_request") => ({ type, ruleset_id: id });
  /** `leftToHost` when each ruleset in `sets` answers as given. */
  async function left(rules: unknown[], sets: Record<number, StubReply | Error>, admin = false) {
    const { transport, host } = setup();
    transport.on("GET", BRANCH, { json: OPEN }).on("GET", RULES, { json: rules });
    transport.on("GET", R, { json: { permissions: { admin } } });
    for (const [id, answer] of Object.entries(sets)) transport.on("GET", SET(Number(id)), answer);
    return (await host.checks.requiredFor(repo, "main")).leftToHost;
  }
  const says = (value?: unknown): StubReply => ({ json: { current_user_can_bypass: value } });

  it("are named for every type that holds back a merge, with what GitHub says of the account", async () => {
    for (const type of [
      ...["pull_request", "merge_queue", "required_linear_history", "required_signatures"],
      ...["required_deployments", "code_scanning", "code_quality", "code_coverage"],
      ...["license_compliance_scanning", "update", "commit_message_pattern"],
      ...["commit_author_email_pattern", "committer_email_pattern", "file_path_restriction"],
      ...["max_file_path_length", "file_extension_restriction", "max_file_size"],
    ]) {
      for (const [value, mayBypass] of [
        ...([
          ["never", false],
          ["always", true],
        ] as const),
        ...([
          ["exempt", true],
          ["pull_requests_only", true],
        ] as const),
        ...([
          ["invented", null],
          [undefined, null],
          [null, null],
        ] as const),
      ]) {
        const answer = await left([from(11, type), from(11, type)], { 11: says(value) });
        assert.deepEqual(answer, { rules: [type], mayBypass }, `${type}: ${String(value)}`);
      }
    }
  });

  it("bind the account only when every ruleset that contributed a rule says never", async () => {
    const rules = [from(11), from(12, "deletion")];
    const bound = async (second: StubReply | Error) =>
      (await left(rules, { 11: says("never"), 12: second }))?.mayBypass;
    assert.equal(await bound(says("never")), false);
    assert.equal(await bound(says("always")), true);
    for (const answer of [
      ...[says(), forbidden, new HostError("not_found", "hidden", 404)],
      { json: { current_user_can_bypass: 7 } },
    ]) {
      assert.equal(await bound(answer), null);
    }
    assert.equal((await left([from(11), from(undefined)], { 11: says("never") }))?.mayBypass, null);
  });

  it("are read again when GitHub answers with a rate limit, not judged", async () => {
    const limited = new RateLimited("later", "primary", new Date(0));
    await assert.rejects(left([from(11)], { 11: limited }), limited);
  });
});
