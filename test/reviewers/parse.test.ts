import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";

import { buildReviewer, parseReviewerChain, parseReviewerSpec } from "../../src/reviewers/parse.js";
import { chainProblems, createReviewerRegistry } from "../../src/reviewers/registry.js";
import { ReviewerSpecError } from "../../src/reviewers/shared.js";
import { FakeAgentReviewLauncher } from "../fakes/agentReviewLauncher.js";

const HELPER = { id: "9001", login: "review-helper[bot]", bot: true };
const ALICE = { id: "101", login: "alice" };

const minimal = {
  kind: "comment-summoned",
  id: "helper",
  actors: [HELPER],
  summon: { comment: "/review-helper review" },
  approved: { in: ["comment"], match: "all clear", commit: "commit ([0-9a-f]{7,40})" },
};

describe("parseReviewerSpec", () => {
  it("applies conservative defaults", () => {
    const spec = parseReviewerSpec(minimal);
    assert.deepEqual(spec, {
      kind: "comment-summoned",
      id: "helper",
      actors: [HELPER],
      summon: { comment: "/review-helper review" },
      approved: { in: ["comment"], match: "all clear", commit: "commit ([0-9a-f]{7,40})" },
      changes: { unresolvedThreads: true, changesRequestedReviews: true },
      declined: [],
      policy: {
        maxSummonsPerHead: 3,
        silenceMinutes: 20,
        summonIdentity: "bot",
        autoReviewsOnPush: false,
        allowTimeBoundApproval: false,
      },
    });
  });

  it("time-bound approval is off for every kind unless asked for", () => {
    const specs = [
      parseReviewerSpec(minimal),
      parseReviewerSpec({ kind: "native-review", id: "humans", users: [ALICE] }),
      parseReviewerSpec({ kind: "status-check", id: "check", check: "build", source: "app:7" }),
      parseReviewerSpec({ kind: "agent", id: "second" }),
    ];
    for (const spec of specs) assert.equal(spec.policy.allowTimeBoundApproval, false, spec.id);
    const opted = parseReviewerSpec({ ...minimal, policy: { allow_time_bound_approval: true } });
    assert.equal(opted.policy.allowTimeBoundApproval, true);
  });

  it("people are not chased and a check is never summoned", () => {
    const humans = parseReviewerSpec({ kind: "native-review", id: "humans", users: [ALICE] });
    assert.equal(humans.policy.silenceMinutes, 0);
    const check = parseReviewerSpec({
      kind: "status-check",
      id: "check",
      check: "build",
      source: "app:7",
      policy: { auto_reviews_on_push: false },
    });
    assert.equal(check.policy.autoReviewsOnPush, true);
  });

  const bad: [string, unknown][] = [
    ["not an object", "comment-summoned"],
    ["an unknown kind", { ...minimal, kind: "telepathy" }],
    ["an unknown key", { ...minimal, aproved: {} }],
    ["an unknown policy key", { ...minimal, policy: { allow_time_bound_aproval: true } }],
    ["a missing approval rule", { kind: "comment-summoned", id: "x", actors: [HELPER] }],
    ["a login in place of an account", { ...minimal, actors: ["review-helper[bot]"] }],
    ["an account whose id is a login", { ...minimal, actors: [{ id: "review-helper" }] }],
    ["a native reviewer listed by login", { kind: "native-review", id: "h", users: ["alice"] }],
    ["a status check without a source", { kind: "status-check", id: "c", check: "build" }],
    ["an unknown independence rule", { kind: "agent", id: "second", independence: "whatever" }],
    ["an empty actor list", { ...minimal, actors: [] }],
    ["a negative budget", { ...minimal, policy: { max_summons_per_head: -1 } }],
    [
      "a failing conclusion as acceptable",
      { kind: "status-check", id: "c", check: "build", source: "app:7", accept: ["failure"] },
    ],
    ["a blank id", { ...minimal, id: "" }],
  ];
  for (const [name, input] of bad) {
    it(`refuses ${name}`, () => {
      assert.throws(() => parseReviewerSpec(input), ReviewerSpecError);
    });
  }

  it("names the place of a problem without repeating configured values", () => {
    assert.throws(
      () =>
        parseReviewerSpec({ ...minimal, summon: { comment: 42, secret_note: "hunter2-value" } }),
      (err: unknown) =>
        err instanceof ReviewerSpecError &&
        err.message.includes('reviewer "helper"') &&
        err.message.includes("summon") &&
        !err.message.includes("hunter2-value"),
    );
  });
});

describe("a definition whose approval is none", () => {
  it("loads and has no approval rule", () => {
    const spec = parseReviewerSpec({ ...minimal, approved: "none" });
    assert.equal("approved" in spec, false);
    assert.equal(buildReviewer(spec).id, minimal.id);
  });
});

describe("buildReviewer", () => {
  it("builds each kind and runs its definition checks", () => {
    assert.equal(buildReviewer(parseReviewerSpec(minimal)).id, "helper");
    assert.throws(
      () =>
        buildReviewer(parseReviewerSpec({ ...minimal, approved: { in: ["comment"], match: "(" } })),
      ReviewerSpecError,
    );
    const team = parseReviewerSpec({ kind: "native-review", id: "humans", teams: ["maintainers"] });
    assert.throws(() => buildReviewer(team), /not resolved/u);
    assert.equal(
      buildReviewer(team, { teamMembers: { maintainers: [{ id: "101", bot: false }] } }).id,
      "humans",
    );
  });

  it("an agent reviewer must be independent of the fixer unless configuration says otherwise", () => {
    const strict = parseReviewerSpec({ kind: "agent", id: "second" });
    assert.equal(strict.kind === "agent" && strict.independence, "different-runner");
    const lax = parseReviewerSpec({ kind: "agent", id: "second", independence: "allow" });
    assert.equal(lax.kind === "agent" && lax.independence, "allow");
  });

  it("a summon carries the hidden marker unless configuration switches it off", () => {
    const usual = parseReviewerSpec(minimal);
    assert.equal(usual.kind === "comment-summoned" && usual.summon.marker, undefined);
    const free = parseReviewerSpec({
      ...minimal,
      summon: { comment: "/review-helper review", marker: "none" },
    });
    assert.equal(free.kind === "comment-summoned" && free.summon.marker, "none");
    assert.throws(
      () => parseReviewerSpec({ ...minimal, summon: { comment: "x", marker: "visible" } }),
      ReviewerSpecError,
    );
  });

  it("an account is a person unless it is marked as a bot", () => {
    const spec = parseReviewerSpec({ kind: "native-review", id: "humans", users: [ALICE] });
    assert.deepEqual(spec.kind === "native-review" && spec.users, [
      { id: "101", login: "alice", bot: false },
    ]);
  });

  it("refuses an agent reviewer when the host supplies no launcher", () => {
    const spec = parseReviewerSpec({ kind: "agent", id: "second" });
    assert.throws(() => buildReviewer(spec), /not available/u);
    assert.equal(
      buildReviewer(spec, { agentLauncher: new FakeAgentReviewLauncher() }).id,
      "second",
    );
  });
});

describe("chains and the registry", () => {
  const registry = createReviewerRegistry([
    buildReviewer(parseReviewerSpec(minimal)),
    buildReviewer(
      parseReviewerSpec({ kind: "status-check", id: "check", check: "build", source: "app:7" }),
    ),
  ]);

  it("looks reviewers up by id and refuses a duplicate id", () => {
    assert.deepEqual(registry.ids(), ["helper", "check"]);
    assert.equal(registry.get("helper")?.id, "helper");
    assert.equal(registry.get("nobody"), undefined);
    const one = buildReviewer(parseReviewerSpec(minimal));
    assert.throws(() => createReviewerRegistry([one, one]), /defined twice/u);
  });

  it("parses chains strictly", () => {
    assert.deepEqual(parseReviewerChain({ mode: "all", reviewers: ["helper", "check"] }), {
      mode: "all",
      reviewers: ["helper", "check"],
    });
    assert.deepEqual(parseReviewerChain({ mode: "quorum", quorum: 1, reviewers: ["helper"] }), {
      mode: "quorum",
      quorum: 1,
      reviewers: ["helper"],
    });
    for (const input of [
      { mode: "most", reviewers: ["helper"] },
      { mode: "all", reviewers: [] },
      { mode: "quorum", reviewers: ["helper"] },
      { mode: "any", quorum: 1, reviewers: ["helper"] },
    ]) {
      assert.throws(() => parseReviewerChain(input), ReviewerSpecError, JSON.stringify(input));
    }
  });

  it("reports every problem of a chain against the registry", () => {
    assert.deepEqual(chainProblems({ mode: "all", reviewers: ["helper", "check"] }, registry), []);
    assert.deepEqual(
      chainProblems(
        { mode: "quorum", quorum: 3, reviewers: ["helper", "helper", "ghost"] },
        registry,
      ),
      ["the chain lists a reviewer twice", 'reviewer "ghost" is not defined'],
    );
    assert.deepEqual(
      chainProblems({ mode: "quorum", quorum: 2, reviewers: ["helper"] }, registry),
      ["quorum must be between 1 and 1"],
    );
    assert.deepEqual(chainProblems({ mode: "any", reviewers: [] }, registry), [
      "the chain has no reviewers",
    ]);
  });
});

describe("examples/reviewers", () => {
  const dir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "examples",
    "reviewers",
  );
  const all = readdirSync(dir).filter((name) => name.endsWith(".yaml"));
  // A definition of a real product; it holds placeholders the operator must fill in.
  const hosted = all.filter(
    (name) => name.startsWith("hosted-") && name !== "hosted-comment-bot.yaml",
  );
  const files = all.filter((name) => !hosted.includes(name));

  it("has examples", () => {
    assert.ok(files.length >= 4);
  });

  for (const file of files) {
    it(`${file} parses, builds and carries the verification warning`, () => {
      const source = readFileSync(path.join(dir, file), "utf8");
      assert.match(source, /ILLUSTRATION ONLY/u);
      assert.match(source, /Verify /u);
      const spec = parseReviewerSpec(parseYaml(source));
      assert.equal(`${spec.id}.yaml`, file);
      assert.equal(buildReviewer(spec).id, spec.id);
    });
  }

  /** A hosted definition with every placeholder replaced by an invented value. */
  const filled = (source: string): unknown =>
    parseYaml(
      source
        .replaceAll(/"FILL IN: the account id[^"]*"/gu, '"900001"')
        .replaceAll(/"FILL IN: the id of the app[^"]*"/gu, '"app:4242"')
        .replaceAll(/"FILL IN: the words[^"]*"/gu, '"^nothing to report"'),
    );

  for (const file of hosted) {
    it(`${file} does not load until it is filled in, and names its source`, () => {
      const source = readFileSync(path.join(dir, file), "utf8");
      assert.match(source, /ILLUSTRATION ONLY/u);
      assert.match(source, /read \d{4}-\d{2}-\d{2}:\s+(?:# +)?https:\/\//u);
      assert.throws(() => parseReviewerSpec(parseYaml(source)), /still has to be filled in: /u);
      const spec = parseReviewerSpec(filled(source));
      assert.equal(`${spec.id}.yaml`, file);
      assert.equal(buildReviewer(spec).id, spec.id);
    });
  }

  it("covers the hosted reviewers docs/reviewers.md lists", () => {
    assert.deepEqual(hosted, [
      "hosted-bugbot.yaml",
      "hosted-claude.yaml",
      "hosted-codex.yaml",
      "hosted-copilot.yaml",
    ]);
  });

  it("refuses a placeholder phrase wherever it stands, naming the place", () => {
    const source = readFileSync(path.join(dir, "hosted-comment-bot.yaml"), "utf8");
    const phrase = source.replace("^no blocking issues found", "fill in: the words");
    assert.throws(
      () => parseReviewerSpec(parseYaml(phrase)),
      /still has to be filled in: approved\.match/u,
    );
  });

  it("no hosted definition takes a neutral check as a pass", () => {
    const source = readFileSync(path.join(dir, "hosted-bugbot.yaml"), "utf8");
    const spec = parseReviewerSpec(filled(source));
    assert.ok(spec.kind === "status-check");
    assert.deepEqual(spec.accept, ["success"]);
  });
});
