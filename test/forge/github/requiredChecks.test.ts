import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, RateLimited } from "../../../src/forge/types.js";
import { setup } from "./hostSetup.js";
import { R, repo } from "./restFixtures.js";
import { StubTransport } from "./stubTransport.js";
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

/** GitHub's answer about the rules of classic protection beyond the checks. */
const details = (rule: Record<string, unknown> | null): unknown => ({
  data: {
    repository: {
      ref: {
        refUpdateRule: rule && {
          ...{ requiredApprovingReviewCount: 0, requiresCodeOwnerReviews: false },
          ...{ requiresLinearHistory: false, requiresSignatures: false, viewerCanPush: true },
          requiresConversationResolution: false,
          ...rule,
        },
      },
    },
  },
});

const NO_TERMS = {
  ...{
    approvals: 0,
    extraForBotAuthor: false,
    codeOwners: false,
    methods: null,
    queue: false,
    signed: false,
  },
};
const LINEAR = ["squash", "rebase"];

function read(branch: StubReply | Error, rules: StubReply | Error, admin?: boolean) {
  const { transport, host } = setup();
  transport.on("GET", BRANCH, branch).on("GET", RULES, rules);
  transport.on("GET", R, { json: admin === undefined ? {} : { permissions: { admin } } });
  transport.onGraphql("refUpdateRule", () => ({ json: details({}) }));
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
      leftToHost: [],
      conversations: false,
    });
    const calls = [`GET ${BRANCH}`, `GET ${RULES}`, "POST /graphql"];
    assert.deepEqual(transport.calls, calls, "three reads, the last one a GraphQL query");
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
        leftToHost: [],
        conversations: false,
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
      leftToHost: [],
      conversations: false,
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
  const from = (id: number | undefined, type = "required_deployments") => ({
    type,
    ruleset_id: id,
  });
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
        assert.deepEqual(
          answer,
          [{ rules: [type], terms: NO_TERMS, mayBypass, confirmable: true }],
          `${type}: ${String(value)}`,
        );
      }
    }
  });

  it("are split into what Hail can check and what it cannot, the strictest value winning", async () => {
    const review = (parameters: Record<string, unknown>) => ({
      ...from(11, "pull_request"),
      parameters: {
        ...{ required_approving_review_count: 1, require_code_owner_review: false },
        ...{ dismiss_stale_reviews_on_push: true, require_last_push_approval: true },
        ...{ required_review_thread_resolution: true, ...parameters },
      },
    });
    const team = (minimum_approvals: number) => ({ minimum_approvals, file_patterns: ["*"] });
    const cases: [unknown[], Record<string, unknown>, string[]][] = [
      [[review({})], { approvals: 1 }, []],
      [[review({ required_approving_review_count: 2 }), review({})], { approvals: 2 }, []],
      [
        [review({ require_code_owner_review: true }), from(11, "merge_queue")],
        { approvals: 1, codeOwners: true, queue: true },
        [],
      ],
      [
        [{ ...from(11, "merge_queue"), parameters: { grouping_strategy: "HEADGREEN" } }],
        { queue: true, queueOnLast: true },
        [],
      ],
      [
        [{ ...from(11, "merge_queue"), parameters: { grouping_strategy: "ALLGREEN" } }],
        { queue: true },
        [],
      ],
      [
        [
          review({ allowed_merge_methods: ["merge", "squash"] }),
          from(11, "required_linear_history"),
        ],
        { approvals: 1, methods: ["squash"] },
        [],
      ],
      [
        [review({ require_extra_approval_for_unattributed_changes: true })],
        { approvals: 1, extraForBotAuthor: true },
        [],
      ],
      [[review({ required_reviewers: [team(0)] })], { approvals: 1 }, []],
      [[from(11, "required_signatures")], { signed: true }, []],
      [
        [review({ required_reviewers: [team(0), team(1)], invented: true })],
        { approvals: 1 },
        ["pull_request parameter invented", "pull_request parameter required_reviewers"],
      ],
      [[from(11, "pull_request")], {}, ["pull_request"]],
    ];
    for (const [rules, terms, names] of cases) {
      const [found] = (await left(rules, { 11: says("never") })) ?? [];
      assert.deepEqual(found?.terms, { ...NO_TERMS, ...terms });
      assert.deepEqual(found.rules, names);
    }
    const harmless = review({ required_approving_review_count: 0 });
    assert.deepEqual(await left([harmless], { 11: says("always") }), [], "nothing is asked for");
  });

  it("bind the account only when every ruleset that contributed a rule says never", async () => {
    const rules = [from(11), from(12, "deletion")];
    const bound = async (second: StubReply | Error) =>
      (await left(rules, { 11: says("never"), 12: second }))?.[0]?.mayBypass;
    assert.equal(await bound(says("never")), false);
    assert.equal(await bound(says("always")), true);
    for (const answer of [
      ...[says(), forbidden, new HostError("not_found", "hidden", 404)],
      { json: { current_user_can_bypass: 7 } },
    ]) {
      assert.equal(await bound(answer), null);
    }
    assert.equal(
      (await left([from(11), from(undefined)], { 11: says("never") }))?.[0]?.mayBypass,
      null,
    );
  });

  it("are read again when GitHub answers with a rate limit, not judged", async () => {
    const limited = new RateLimited("later", "primary", new Date(0));
    await assert.rejects(left([from(11)], { 11: limited }), limited);
  });
});

describe("rules of classic protection beyond the checks", () => {
  const PROTECTED = { json: classic([{ context: "build", app_id: 1 }]) };
  async function left(answer: StubReply | Error, admin?: boolean, branch: StubReply = PROTECTED) {
    const { transport, host } = setup();
    transport.on("GET", BRANCH, branch).on("GET", RULES, { json: [] });
    transport.on("GET", R, { json: admin === undefined ? {} : { permissions: { admin } } });
    transport.onGraphql("refUpdateRule", () => answer);
    const { leftToHost } = await host.checks.requiredFor(repo, "main");
    return { leftToHost, calls: transport.calls };
  }

  it("are named one by one, and the bypass is never excluded", async () => {
    for (const [rule, rules, terms] of [
      [{ requiredApprovingReviewCount: 2 }, [], { approvals: 2 }],
      [{ requiresCodeOwnerReviews: true }, [], { codeOwners: true }],
      [{ requiresLinearHistory: true }, [], { methods: LINEAR }],
      [{ requiresSignatures: true }, [], { signed: true }],
    ] as const) {
      for (const [admin, mayBypass] of [
        ...([
          [true, true],
          [false, null],
          [undefined, null],
        ] as const),
      ]) {
        const answer = await left({ json: details(rule) }, admin);
        const expected = { rules, terms: { ...NO_TERMS, ...terms }, mayBypass, confirmable: false };
        assert.deepEqual(answer.leftToHost, [expected]);
      }
    }
  });

  it("are none when GitHub shows a protection that asks for checks only", async () => {
    for (const count of [0, null]) {
      const answer = await left({ json: details({ requiredApprovingReviewCount: count }) }, true);
      assert.deepEqual(answer.leftToHost, []);
    }
  });

  it("are one unknown rule when the branch is protected and GitHub does not show how", async () => {
    const hidden = "classic branch protection, details not shown";
    for (const answer of [
      ...[forbidden, new HostError("not_found", "hidden", 404), { json: details(null) }],
      ...[
        { json: { data: { repository: null } } },
        { json: { data: { repository: { ref: null } } } },
      ],
      { json: details({ requiresSignatures: "yes" }) },
    ]) {
      const { leftToHost } = await left(answer);
      assert.deepEqual(leftToHost, [{ rules: [hidden], mayBypass: null, confirmable: false }]);
    }
  });

  it("are not asked for where there is no classic protection, and a transient error is thrown", async () => {
    const { leftToHost, calls } = await left(forbidden, true, { json: OPEN });
    assert.deepEqual(leftToHost, []);
    assert.equal(
      calls.some((call) => call.includes("graphql")),
      false,
    );
    const later = new HostError("transient", "try again");
    await assert.rejects(left(later), later);
  });
});

describe("whether conversations have to be resolved", () => {
  const PROTECTED = { json: classic([]) };
  const review = (parameters: Record<string, unknown>) => ({
    json: [{ type: "pull_request", ruleset_id: 11, parameters }],
  });
  const REVIEW = {
    ...{ required_approving_review_count: 0, require_code_owner_review: false },
    required_review_thread_resolution: false,
  };
  async function asked(
    branch: StubReply | Error,
    rules: StubReply | Error,
    beyond: StubReply | Error = { json: details({}) },
  ) {
    const { transport, host } = setup();
    transport.on("GET", BRANCH, branch).on("GET", RULES, rules).on("GET", R, { json: {} });
    transport.onGraphql("refUpdateRule", () => beyond);
    return (await host.checks.requiredFor(repo, "main")).conversations;
  }

  it("is no only when every source says so", async () => {
    const none = { json: [] };
    const asks = { json: details({ requiresConversationResolution: true }) };
    assert.equal(await asked({ json: OPEN }, none), false);
    assert.equal(await asked(PROTECTED, review(REVIEW)), false);
    assert.equal(await asked(PROTECTED, none, asks), true);
    for (const value of [true, null, undefined]) {
      const rule = { ...REVIEW, required_review_thread_resolution: value };
      assert.equal(await asked({ json: OPEN }, review(rule)), true, String(value));
    }
    // What could not be read is not known, unless the other source asks already.
    assert.equal(await asked(forbidden, none), undefined);
    assert.equal(await asked({ json: OPEN }, forbidden), undefined);
    assert.equal(await asked(PROTECTED, none, forbidden), undefined);
    assert.equal(await asked(PROTECTED, forbidden, asks), true);
  });
});

describe("whether classic protection restricts who may push", () => {
  const RESTRICTED = {
    ...{ rules: ["restricted pushes"], terms: NO_TERMS, mayBypass: null, confirmable: false },
  };
  const canPush = (viewerCanPush: boolean): StubReply => ({ json: details({ viewerCanPush }) });
  const over = (transport: StubTransport, push: StubReply | Error): StubTransport =>
    transport.onGraphql("refUpdateRule", () => push);

  /**
   * GitHub says no to the credential for reading. `writer` is what it says to
   * the one that writes; without it the test fails when that one is used.
   */
  async function ask(writes: boolean | Error, writer?: StubReply | Error, reads = false) {
    const readTransport = over(new StubTransport(), canPush(reads));
    readTransport
      .on("GET", BRANCH, { json: classic([]) })
      .on("GET", RULES, { json: [] })
      .on("GET", R, { json: { permissions: { admin: false } } });
    const { transport, host } = setup("app", {
      readTransport,
      mayWriteContents: () =>
        writes instanceof Error ? Promise.reject(writes) : Promise.resolve(writes),
    });
    if (writer !== undefined) over(transport, writer);
    const { leftToHost, pushUnknown } = await host.checks.requiredFor(repo, "main");
    assert.deepEqual(transport.writes, [], "asking changes nothing");
    return { leftToHost, pushUnknown, asked: transport.calls.length };
  }
  const unknown = (asked: number) => ({ leftToHost: [], pushUnknown: true, asked });

  it("is not known to an App that may only read, and no writing credential is asked for", async () => {
    assert.deepEqual(await ask(false), unknown(0));
  });

  it("is what GitHub says to the credential that merges, for an App that may write", async () => {
    const { leftToHost, pushUnknown, asked } = await ask(true, canPush(false));
    assert.deepEqual([leftToHost, pushUnknown, asked], [[RESTRICTED], undefined, 1]);
    const free = await ask(true, canPush(true));
    assert.deepEqual([free.leftToHost, free.pushUnknown, free.asked], [[], undefined, 1]);
    const read = await ask(new Error("not asked"), undefined, true);
    assert.deepEqual([read.leftToHost, read.pushUnknown, read.asked], [[], undefined, 0]);
  });

  it("is not known without a usable answer, and never judged on one that may come later", async () => {
    assert.deepEqual(await ask(forbidden), unknown(0));
    for (const answer of [forbidden, { json: details(null) }]) {
      assert.deepEqual(await ask(true, answer), unknown(1));
    }
    const later = new HostError("transient", "try again");
    await assert.rejects(ask(later), later);
    await assert.rejects(ask(true, later), later);
  });

  it("is a rule for a plain token only where GitHub shows that the token may write", async () => {
    const plain = async (repository: Record<string, unknown>, readToken: boolean) => {
      const reads = over(new StubTransport(), canPush(false));
      const { transport, host } = setup("user", readToken ? { readTransport: reads } : {});
      over(transport, canPush(false)).on("GET", R, { json: repository });
      for (const each of [reads, transport]) {
        each.on("GET", BRANCH, { json: classic([]) }).on("GET", RULES, { json: [] });
      }
      reads.on("GET", R, { json: {} });
      const { leftToHost, pushUnknown } = await host.checks.requiredFor(repo, "main");
      return [leftToHost, pushUnknown];
    };
    for (const readToken of [false, true]) {
      const writes = { allow_squash_merge: true, permissions: { push: true } };
      assert.deepEqual(await plain(writes, readToken), [[RESTRICTED], undefined]);
      const reads = { permissions: { push: false, pull: false } };
      assert.deepEqual(await plain(reads, readToken), [[], true]);
    }
  });
});
