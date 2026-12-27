import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Actor, PullRequest } from "../../../src/forge/types.js";
import type { HandlerDeps } from "../../../src/pipeline/handlers/deps.js";
import type { BaseChange } from "../../../src/pipeline/gate/inputs.js";
import {
  BASE_LOSS_ACCEPTED_EFFECT,
  BASE_LOSS_REFUSED_EFFECT,
} from "../../../src/pipeline/gate/lostBase.js";
import { ALICE, BOB, BOT, MONA, createHarness } from "./harness.js";
import type { Harness, RunReport } from "./harness.js";

const MERGE = "c".repeat(40);
const MERGE_B = "d".repeat(40);
const CAROL: Actor = { login: "carol", id: "u-carol" };
const DAVE: Actor = { login: "dave", id: "u-dave" };
const ERIN: Actor = { login: "erin", id: "u-erin" };
const OPERATOR: Actor = { login: "operator", id: "u-operator" };

interface Setup {
  readonly harness: Harness;
  readonly pr: PullRequest;
  readonly threadKey: string;
  say(author: Actor, body: string): Promise<RunReport>;
}

function lost(path: string, merge = MERGE): BaseChange {
  return { what: "lost", merge, path, found: 0, distinctive: 1, missing: ["keep this"] };
}

function command(
  merge: string,
  paths: readonly string[],
  reason = "the base change was rewritten",
): string {
  return `bot:accept-base-loss ${merge} ${paths.map((path) => JSON.stringify(path)).join(" ")} -- ${reason}`;
}

async function setup(): Promise<Setup> {
  const harness = createHarness();
  const pr = harness.addOptedInPr();
  const threadKey = harness.threadKey(pr.ref);
  const target = { kind: "pr" as const, ...pr.ref };
  await harness.run(harness.jobFor("pr.labeled", pr.ref));
  await harness.store.supersedeQueued(threadKey, "test");
  const say = async (author: Actor, body: string): Promise<RunReport> => {
    harness.clock.advance(60_000);
    const comment = harness.host.addComment(target, author, body);
    const payload = { commentId: comment.id, body: "bot:fix", author: "mona", authorId: "u-mona" };
    return harness.run(harness.jobFor("comment", pr.ref, payload, comment.id));
  };
  return { harness, pr, threadKey, say };
}

function setMergeStep(s: Setup, mergeStep: HandlerDeps["mergeStep"]): void {
  // The bundle is mutable in a test. The handler type keeps the field readonly.
  (s.harness.deps as { mergeStep: HandlerDeps["mergeStep"] }).mergeStep = mergeStep;
}

function showComparison(s: Setup, changes: readonly BaseChange[]): void {
  const step = s.harness.deps.mergeStep;
  setMergeStep(s, {
    ...step,
    facts: {
      ...step.facts,
      scans: (pr: PullRequest) =>
        Promise.resolve({
          secrets: { head: pr.headSha, outcome: "unreadable" as const },
          vulnerabilities: { head: pr.headSha, outcome: "unreadable" as const },
          "base-changes": {
            head: pr.headSha,
            outcome: "blocked" as const,
            baseChanges: changes,
          },
        }),
    },
  });
}

function allowWrite(s: Setup, ...ids: readonly string[]): void {
  for (const id of ids) s.harness.permissions.setPermission(id, "write");
}

const posts = (s: Setup): string[] =>
  s.harness.host
    .peekComments({ kind: "pr", ...s.pr.ref })
    .filter((comment) => comment.author.id === BOT.id)
    .map((comment) => comment.body);

async function accepted(s: Setup) {
  return s.harness.effects.list(BASE_LOSS_ACCEPTED_EFFECT, { threadKey: s.threadKey });
}

describe("accept-base-loss", () => {
  it("accepts the author's command when the account can write, and names the login", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    allowWrite(s, ALICE.id ?? "");
    const report = await s.say(ALICE, command(MERGE, ["src/widget.ts"]));
    assert.equal(report.job.outcome?.kind, "done");
    const rows = await accepted(s);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.head, null);
    assert.equal(rows[0]?.detail?.["merge"], MERGE);
    assert.deepEqual(rows[0]?.detail?.["paths"], ["src/widget.ts"]);
    assert.match(posts(s).join("\n"), /`u-alice` \(`alice`\)/u);
  });

  it("refuses a stranger who cannot write", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    const report = await s.say(BOB, command(MERGE, ["src/widget.ts"]));
    assert.equal(report.job.outcome?.reason, "denied");
    assert.deepEqual(await accepted(s), []);
    assert.match(posts(s).join("\n"), /does not have write access to the repository/u);
  });

  it("does not lift a bot that can write, whatever list names it", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    const settings = s.harness.settings;
    if (settings === null) throw new Error("no settings");
    s.harness.settings = {
      ...settings,
      consentContext: {
        ...settings.consentContext,
        selfAccountIds: [...settings.consentContext.selfAccountIds, OPERATOR.id ?? ""],
        isListedBotAuthor: (actor) => actor.id === CAROL.id,
      },
      authz: {
        ...settings.authz,
        sources: { ...settings.authz.sources, blocked: [ERIN.id ?? ""] },
      },
    };
    const step = s.harness.deps.mergeStep;
    setMergeStep(s, {
      ...step,
      facts: { ...step.facts, bots: () => ({ ids: [DAVE.id ?? ""], logins: [] }) },
    });
    s.harness.deps.self = () => ({ accountIds: [BOT.id ?? "", OPERATOR.id ?? ""] });
    allowWrite(s, BOT.id ?? "", CAROL.id ?? "", DAVE.id ?? "", ERIN.id ?? "", OPERATOR.id ?? "");
    const line = command(MERGE, ["src/widget.ts"]);
    const bot = await s.say(BOT, line);
    assert.equal(bot.job.outcome?.reason, "denied");
    assert.equal((await s.harness.audit.list())[0]?.reason, "bot-actor");
    for (const actor of [CAROL, DAVE, ERIN]) {
      const report = await s.say(actor, line);
      assert.equal(report.job.outcome?.reason, "denied", actor.login);
      const row = (await s.harness.audit.list())[0];
      assert.equal(row?.actorId, actor.id, actor.login);
      assert.equal(row?.reason, "role-too-low", actor.login);
    }
    const own = await s.say(OPERATOR, line);
    assert.equal(own.job.outcome?.reason, "denied");
    const ownRow = (await s.harness.audit.list())[0];
    assert.equal(ownRow?.actorId, OPERATOR.id);
    assert.equal(ownRow?.reason, "role-too-low");
    assert.deepEqual(await accepted(s), []);
    assert.equal(
      posts(s).some((body) => body.includes("`u-bot`")),
      false,
    );
    assert.match(posts(s).join("\n"), /does not hold the role this command needs/u);
  });

  it("tries again, then refuses, when the account's permission cannot be read", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    s.harness.permissions.failWith = new Error("the forge did not answer");
    let report = await s.say(ALICE, command(MERGE, ["src/widget.ts"]));
    assert.deepEqual([report.job.state, posts(s)], ["queued", []], "tried again first");
    while (report.job.state === "queued") {
      const { kind, threadKey, dedupeKey, payload, availableAt } = report.job;
      s.harness.clock.advance(availableAt.getTime() - s.harness.clock.now().getTime());
      report = await s.harness.run({ kind, threadKey, dedupeKey, payload });
    }
    assert.equal(report.job.outcome?.reason, "denied");
    assert.deepEqual(await accepted(s), []);
    assert.match(posts(s).join("\n"), /permission on the repository could not be read/u);
  });

  it("obeys a repository that asks for more than contributor", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    const settings = s.harness.settings;
    if (settings === null) throw new Error("no settings");
    s.harness.settings = {
      ...settings,
      authz: {
        ...settings.authz,
        matrix: { ...settings.authz.matrix, "accept-base-loss": "maintainer" },
      },
    };
    allowWrite(s, ALICE.id ?? "");
    const low = await s.say(ALICE, command(MERGE, ["src/widget.ts"]));
    assert.equal(low.job.outcome?.reason, "denied");
    assert.match(posts(s).join("\n"), /does not hold the role this command needs/u);
    const unwrote = await s.say(MONA, command(MERGE, ["src/widget.ts"]));
    assert.equal(unwrote.job.outcome?.reason, "denied");
    assert.match(posts(s).join("\n"), /does not have write access to the repository/u);
    allowWrite(s, MONA.id ?? "");
    const report = await s.say(MONA, command(MERGE, ["src/widget.ts"]));
    assert.equal(report.job.outcome?.kind, "done");
    assert.equal((await accepted(s)).length, 1);
  });

  it("counts a command that write access let through", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    const settings = s.harness.settings;
    if (settings === null) throw new Error("no settings");
    s.harness.settings = {
      ...settings,
      rateLimits: { ...settings.rateLimits, perActor: { max: 1, windowMs: 3_600_000 } },
    };
    allowWrite(s, ALICE.id ?? "");
    const first = await s.say(ALICE, command(MERGE, ["src/widget.ts"]));
    assert.equal(first.job.outcome?.kind, "done");
    const second = await s.say(ALICE, command(MERGE, ["src/widget.ts"], "said again"));
    assert.equal(second.job.outcome?.reason, "denied");
    assert.equal((await s.harness.audit.list())[0]?.reason, "rate-limited");
    assert.equal((await accepted(s)).length, 1);
  });

  it("refuses a path that is not a finding, and all where it is not allowed", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    allowWrite(s, ALICE.id ?? "");
    const wrong = await s.say(ALICE, command(MERGE, ["src/missing.ts"]));
    assert.equal(wrong.job.outcome?.kind, "done");
    assert.match(posts(s).join("\n"), /src\/missing\.ts/u);
    await s.say(ALICE, `bot:accept-base-loss ${MERGE} all -- could not compare`);
    assert.match(posts(s).join("\n"), /only for a merge that could not be compared/u);
    assert.deepEqual(await accepted(s), []);
    const refused = await s.harness.effects.list(BASE_LOSS_REFUSED_EFFECT, {
      threadKey: s.threadKey,
    });
    assert.equal(refused.length, 2);
  });

  it("accepts a file whose name is all, and not the whole merge", async () => {
    const s = await setup();
    showComparison(s, [lost("all")]);
    allowWrite(s, ALICE.id ?? "");
    const report = await s.say(ALICE, command(MERGE, ["all"]));
    assert.equal(report.job.outcome?.kind, "done");
    const rows = await accepted(s);
    assert.equal(rows[0]?.detail?.["whole"], undefined);
    assert.deepEqual(rows[0]?.detail?.["paths"], ["all"]);
  });

  it("accepts one merge and leaves the other, and a new head keeps that", async () => {
    const s = await setup();
    showComparison(s, [lost("src/a.ts", MERGE), lost("src/b.ts", MERGE_B)]);
    allowWrite(s, ALICE.id ?? "");
    await s.say(ALICE, command(MERGE, ["src/a.ts"]));
    const rows = await accepted(s);
    assert.deepEqual(
      rows.map((row) => row.detail?.["merge"]),
      [MERGE],
    );
    assert.equal(rows[0]?.head, null);
    s.harness.host.pushHead(s.pr.ref);
    assert.deepEqual(
      (await accepted(s)).map((row) => row.detail?.["merge"]),
      [MERGE],
    );
  });

  it("needs a second person when the repository asks: the author, the maker, a third person, unreadable commits", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    const settings = s.harness.settings;
    if (settings === null) throw new Error("no settings");
    s.harness.settings = { ...settings, lostBaseSecondPerson: true };
    allowWrite(s, ALICE.id ?? "", BOB.id ?? "", MONA.id ?? "");
    const line = command(MERGE, ["src/widget.ts"]);
    s.harness.host.noteCommit(s.pr.ref.repo, MERGE, [], [BOB.id ?? ""]);
    s.harness.host.noteCommit(s.pr.ref.repo, s.pr.headSha, [MERGE], []);
    const author = await s.say(ALICE, line);
    assert.equal(author.job.outcome?.kind, "done");
    assert.match(posts(s).join("\n"), /somebody other than the author of the pull request/u);
    await s.say(BOB, line);
    assert.match(posts(s).join("\n"), /needs somebody other than an author or committer/u);
    assert.deepEqual(await accepted(s), []);
    const third = await s.say(MONA, line);
    assert.equal(third.job.outcome?.kind, "done");
    assert.equal((await accepted(s)).length, 1);

    const unread = await setup();
    showComparison(unread, [lost("src/widget.ts")]);
    const again = unread.harness.settings;
    if (again === null) throw new Error("no settings");
    unread.harness.settings = { ...again, lostBaseSecondPerson: true };
    allowWrite(unread, MONA.id ?? "");
    unread.harness.host.fail("prs.commits", new Error("the list was cut off"));
    const report = await unread.say(MONA, line);
    assert.equal(report.job.outcome?.kind, "done");
    assert.match(posts(unread).join("\n"), /commits of the pull request could not be read/u);
    assert.deepEqual(await accepted(unread), []);
  });

  it("joins the lines of one merge in one comment, and keeps two merges apart", async () => {
    const s = await setup();
    showComparison(s, [lost("src/a.ts"), lost("src/b.ts"), lost("src/c.ts", MERGE_B)]);
    allowWrite(s, ALICE.id ?? "");
    const report = await s.say(
      ALICE,
      [
        command(MERGE, ["src/a.ts"], "first reason"),
        command(MERGE.slice(0, 12), ["src/b.ts"], "second reason"),
        command(MERGE_B, ["src/c.ts"], "first reason"),
      ].join("\n"),
    );
    assert.equal(report.job.outcome?.kind, "done");
    const rows = await accepted(s);
    assert.equal(rows.length, 2);
    const one = rows.find((row) => row.detail?.["merge"] === MERGE);
    assert.deepEqual(one?.detail?.["paths"], ["src/a.ts", "src/b.ts"]);
    assert.equal(one?.detail?.["reason"], "first reason; second reason");
    assert.equal(one?.detail?.["whole"], undefined);
    const other = rows.find((row) => row.detail?.["merge"] === MERGE_B);
    assert.deepEqual(other?.detail?.["paths"], ["src/c.ts"]);
    const told = posts(s).join("\n");
    assert.match(told, /src\/a\.ts/u);
    assert.match(told, /src\/b\.ts/u);
    assert.match(told, /src\/c\.ts/u);
  });

  it("records all and the named paths of one merge as one acceptance", async () => {
    const s = await setup();
    showComparison(s, [
      lost("src/a.ts"),
      lost("all"),
      { what: "not-judged", merge: MERGE, because: "no-common-commit" },
    ]);
    allowWrite(s, ALICE.id ?? "");
    await s.say(
      ALICE,
      [
        `bot:accept-base-loss ${MERGE} all -- could not compare`,
        command(MERGE, ["src/a.ts", "all"], "put the lines back"),
      ].join("\n"),
    );
    const rows = await accepted(s);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.detail?.["whole"], true);
    assert.equal(rows[0]?.detail?.["files"], true);
    assert.deepEqual(rows[0]?.detail?.["paths"], ["src/a.ts", "all"]);
    const told = posts(s).join("\n");
    assert.match(told, /could not be compared/u);
    assert.match(told, /src\/a\.ts/u);
  });

  it("two comments about one merge stay two records", async () => {
    const s = await setup();
    showComparison(s, [lost("src/a.ts"), lost("src/b.ts")]);
    allowWrite(s, ALICE.id ?? "");
    await s.say(ALICE, command(MERGE, ["src/a.ts"], "the first comment"));
    await s.say(ALICE, command(MERGE, ["src/b.ts"], "the second comment"));
    const rows = await accepted(s);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => row.detail?.["paths"]),
      [["src/a.ts"], ["src/b.ts"]],
    );
  });

  it("does not notify from a path or a reason", async () => {
    const s = await setup();
    const path = "src/@octo-user/a.ts";
    showComparison(s, [lost(path)]);
    allowWrite(s, ALICE.id ?? "");
    await s.say(ALICE, command(MERGE, [path], "ask @octo-user"));
    const body = posts(s).join("\n");
    assert.equal(body.includes("@octo-user"), false);
    assert.ok(body.includes(`@${"\u200B"}octo-user`));
  });

  it("sends no stop from the command while the repository is in shadow mode", async () => {
    const s = await setup();
    showComparison(s, [lost("src/widget.ts")]);
    allowWrite(s, ALICE.id ?? "");
    s.harness.mode = "shadow";
    const report = await s.say(ALICE, command(MERGE, ["src/missing.ts"]));
    assert.equal(report.job.outcome?.kind, "done");
    assert.deepEqual(posts(s), []);
    const refused = await s.harness.effects.list(BASE_LOSS_REFUSED_EFFECT, {
      threadKey: s.threadKey,
    });
    assert.equal(refused[0]?.detail?.["shadow"], true);
  });
});
