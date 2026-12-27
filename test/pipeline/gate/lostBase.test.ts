import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_PERMISSION_MATRIX } from "../../../src/authz/matrix.js";
import { NO_ROLE_SOURCES } from "../../../src/authz/roles.js";
import type { Actor, Comment } from "../../../src/forge/types.js";
import { createGate, DEFAULT_GATE_CONFIG } from "../../../src/pipeline/gate/index.js";
import type { BaseChange, ScanInput } from "../../../src/pipeline/gate/index.js";
import {
  LOST_MESSAGE,
  REASON_PLACEHOLDER,
  UNCOMPARED_MESSAGE,
  acceptanceOf,
  judgeLostBase,
  lostBaseNotice,
  lostBaseRemark,
  lostBaseWords,
  outstandingOf,
  parseAcceptRest,
  pasteCommand,
  secondPersonSentence,
} from "../../../src/pipeline/gate/lostBase.js";
import { DEFAULT_COMMAND_TAG_SET } from "../../../src/pipeline/handlers/deps.js";
import { commandsIn, judgeCommand } from "../../../src/pipeline/handlers/commandRead.js";
import { renderNotice } from "../../../src/pipeline/notices.js";
import type { Notice } from "../../../src/pipeline/types.js";
import { mentionsTag } from "../../../src/util/tags.js";
import { HEAD, OTHER, passingInputs, passingSnapshot } from "./fixtures.js";

const MERGE = "c".repeat(40);
const MERGE_B = "d".repeat(40);
const TAG = "bot:accept-base-loss";

function lost(
  path: string,
  merge = MERGE,
  extra: { compared?: number; lines?: number; missing?: readonly string[] } = {},
): BaseChange {
  const change = {
    what: "lost" as const,
    merge,
    path,
    found: 0,
    distinctive: 1,
    missing: extra.missing ?? ["keep this"],
  };
  if (extra.compared === undefined || extra.lines === undefined) return change;
  return { ...change, compared: extra.compared, lines: extra.lines };
}

function unsure(path: string, merge = MERGE): BaseChange {
  return { what: "unsure", merge, path, found: 0, distinctive: 1, missing: [] };
}

function scan(
  changes: readonly BaseChange[],
  outcome: ScanInput["outcome"] = "blocked",
  head = HEAD,
): ScanInput {
  return { head, outcome, ...(changes.length === 0 ? {} : { baseChanges: changes }) };
}

function blockedReason(changes: readonly BaseChange[], accepted = []) {
  const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "block" });
  const inputs = passingInputs({
    baseChanges: scan(changes),
    ...(accepted.length === 0 ? {} : { acceptedBaseLoss: accepted }),
  });
  const result = gate.evaluate(passingSnapshot(), inputs);
  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") throw new Error("unreachable");
  return result.blockers[0];
}

describe("lost base changes", () => {
  it("blocks for a plain loss and does not for a guess", () => {
    const blocker = blockedReason([lost("src/widget.ts")]);
    assert.equal(blocker?.stop, "refuse");
    assert.equal(blocker?.message, LOST_MESSAGE);
    assert.match(blocker?.reason ?? "", /^base-changes-lost-[0-9a-f]{12}$/u);
    const guess = judgeLostBase(
      scan([unsure("src/widget.ts"), { what: "gone", merge: MERGE, path: "src/old.ts" }]),
      HEAD,
      "block",
      [],
    );
    assert.equal(guess.kind, "pass");
  });

  it("waits when a stored run stopped early, and never passes it", () => {
    const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "block" });
    const stopped = gate.evaluate(
      passingSnapshot(),
      passingInputs({
        baseChanges: scan([{ what: "not-judged", merge: MERGE, because: "too-long" }]),
      }),
    );
    assert.equal(stopped.kind, "blocked");
    if (stopped.kind === "blocked") {
      assert.equal(stopped.blockers[0]?.reason, "lost-base-changes-unreadable");
      assert.equal(stopped.blockers[0]?.stop, "wait");
    }
    const beside = judgeLostBase(
      scan([lost("src/widget.ts"), { what: "not-judged", merge: MERGE, because: "too-long" }]),
      HEAD,
      "block",
      [],
    );
    assert.equal(beside.kind, "lost");
    assert.equal(
      judgeLostBase(
        scan([{ what: "not-judged", merge: MERGE, because: "too-long" }]),
        HEAD,
        "report",
        [],
      ).kind,
      "pass",
    );
  });

  it("waits for the scan and passes when nobody asked", () => {
    const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "block" });
    const pending = gate.evaluate(
      passingSnapshot(),
      passingInputs({ baseChanges: { head: HEAD, outcome: "pending" } }),
    );
    assert.equal(pending.kind, "blocked");
    if (pending.kind === "blocked") {
      assert.equal(pending.blockers[0]?.reason, "lost-base-changes-pending");
      assert.equal(pending.blockers[0]?.stop, "wait");
    }
    const stale = gate.evaluate(
      passingSnapshot(),
      passingInputs({ baseChanges: { head: OTHER, outcome: "clean" } }),
    );
    assert.equal(stale.kind, "blocked");
    if (stale.kind === "blocked")
      assert.equal(stale.blockers[0]?.reason, "lost-base-changes-stale");
    assert.equal(judgeLostBase(undefined, HEAD, "block", []).kind, "pass");
    assert.equal(judgeLostBase({ head: HEAD, outcome: "clean" }, HEAD, "block", []).kind, "pass");
  });

  it("blocks a lasting failure to compare with its own sentence", () => {
    for (const because of ["no-common-commit", "too-many-merges", "commit-gone"]) {
      const blocker = blockedReason([{ what: "not-judged", merge: MERGE, because }]);
      assert.equal(blocker?.stop, "refuse");
      assert.equal(blocker?.message, UNCOMPARED_MESSAGE);
      assert.match(blocker?.reason ?? "", /^base-changes-uncompared-[0-9a-f]{12}$/u);
    }
    const tried = judgeLostBase(
      { head: HEAD, outcome: "unreadable", tried: true },
      HEAD,
      "block",
      [],
    );
    assert.equal(tried.kind, "failed");
    const waiting = judgeLostBase({ head: HEAD, outcome: "unreadable" }, HEAD, "block", []);
    assert.equal(waiting.kind, "unreadable");
  });

  it("report never blocks, including while the scan is due", () => {
    const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "report" });
    for (const baseChanges of [
      scan([lost("src/widget.ts")]),
      { head: HEAD, outcome: "pending" } as const,
      { head: HEAD, outcome: "unreadable", tried: true } as const,
      scan([{ what: "not-judged", merge: MERGE, because: "too-long" }]),
      scan([{ what: "more" }]),
    ]) {
      assert.equal(gate.evaluate(passingSnapshot(), passingInputs({ baseChanges })).kind, "pass");
    }
    const found = scan([lost("src/widget.ts")]);
    const remark = lostBaseRemark(found, [], HEAD, TAG);
    assert.equal(remark?.what, "This stops nothing.");
    assert.match(remark?.why ?? "", /left out a change of the base/u);
    assert.equal(lostBaseRemark(found, [], HEAD, TAG)?.reason, remark?.reason);
  });

  it("passes once the merge commit has left the pull request", () => {
    assert.equal(judgeLostBase(scan([]), HEAD, "block", []).kind, "pass");
    assert.equal(judgeLostBase(scan([unsure("src/other.ts")]), HEAD, "block", []).kind, "pass");
  });

  it("a plain loss wins over a merge that could not be compared", () => {
    const blocker = blockedReason([
      lost("src/widget.ts"),
      { what: "not-judged", merge: MERGE_B, because: "no-common-commit" },
    ]);
    assert.match(blocker?.reason ?? "", /^base-changes-lost-/u);
  });

  it("accepts one merge and leaves the other", () => {
    const changes = [lost("src/a.ts", MERGE), lost("src/b.ts", MERGE_B)];
    const accepted = [{ merge: MERGE, paths: ["src/a.ts"] }];
    assert.deepEqual(
      outstandingOf(changes, accepted).map((item) =>
        item.kind === "lost" ? item.path : item.kind,
      ),
      ["src/b.ts"],
    );
    const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "block" });
    const inputs = passingInputs({ baseChanges: scan(changes), acceptedBaseLoss: accepted });
    const result = gate.evaluate(passingSnapshot(), inputs);
    assert.equal(result.kind, "blocked");
  });

  it("keeps an acceptance on a new head that still contains the merge", () => {
    const accepted = [{ merge: MERGE, paths: ["src/widget.ts"] }];
    assert.equal(
      judgeLostBase(scan([lost("src/widget.ts")], "blocked", OTHER), OTHER, "block", accepted).kind,
      "pass",
    );
  });

  it("the acceptance is read again at the merge", () => {
    const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "block" });
    const before = passingInputs({ baseChanges: scan([lost("src/widget.ts")]) });
    assert.equal(gate.evaluate(passingSnapshot(), before).kind, "blocked");
    const after = passingInputs({
      baseChanges: scan([lost("src/widget.ts")]),
      acceptedBaseLoss: [{ merge: MERGE, paths: ["src/widget.ts"] }],
    });
    assert.equal(gate.recheck(passingSnapshot(), after, HEAD).kind, "pass");
  });

  it("one notice names every path of the set, and the same set is the same notice", () => {
    const changes = [lost("src/a.ts"), lost("src/b.ts")];
    const gate = createGate({ ...DEFAULT_GATE_CONFIG, lostBaseChanges: "block" });
    const result = gate.evaluate(passingSnapshot(), passingInputs({ baseChanges: scan(changes) }));
    assert.equal(result.kind, "blocked");
    if (result.kind === "blocked") assert.equal(result.blockers.length, 1);
    const first = result.kind === "blocked" ? result.blockers[0] : undefined;
    const second = blockedReason(changes);
    assert.equal(first?.reason, second?.reason);
    const notice: Notice = {
      kind: "gate-blocked",
      threadKey: "octo-org/widgets#7",
      head: HEAD,
      reason: first?.reason ?? "",
      what: "The pull request was not merged.",
      why: LOST_MESSAGE,
      actions: ["Resolve the condition above."],
    };
    const told = lostBaseNotice(notice, scan(changes), [], HEAD, TAG);
    assert.match(told.why, /src\/a\.ts/u);
    assert.match(told.why, /src\/b\.ts/u);
    assert.equal(told.actions.filter((line) => line.includes(TAG)).length, 1);
    assert.match(told.actions.join("\n"), /Merge the base again and keep its side/u);
    const again = lostBaseNotice(notice, scan(changes), [], HEAD, TAG);
    assert.equal(again.reason, told.reason);
    const cut = lostBaseWords([{ kind: "more" }], TAG);
    assert.match(cut.why, /cut off/u);
    assert.match(cut.why, /repaired, or the setting changed/u);
    assert.match(cut.actions.join("\n"), /Repair the merge, or change the setting/u);
    assert.equal(
      cut.actions.some((line) => line.includes(TAG)),
      false,
    );
  });

  it("passes when a cut-off list can only be hiding guesses", () => {
    const guesses: BaseChange[] = [
      unsure("src/widget.ts"),
      { what: "gone", merge: MERGE, path: "src/old.ts" },
      { what: "more" },
    ];
    assert.equal(judgeLostBase(scan(guesses), HEAD, "block", []).kind, "pass");
    assert.equal(outstandingOf(guesses, []).length, 0);
    const hidden = judgeLostBase(scan([{ what: "more" }]), HEAD, "block", []);
    assert.equal(hidden.kind, "uncompared");
    const loss = judgeLostBase(scan([lost("src/a.ts"), { what: "more" }]), HEAD, "block", []);
    assert.equal(loss.kind, "lost");
  });

  it("says how many lines were compared, and quotes a windows path", () => {
    const path = "src\\widget.ts";
    const words = lostBaseWords(
      outstandingOf([lost(path, MERGE, { compared: 10, lines: 20, missing: ["keep\nthis"] })], []),
      TAG,
    );
    assert.match(words.why, /10 of the 20 lines were compared/u);
    assert.match(words.why, /src\\\\widget\.ts/u);
    assert.ok(!words.why.includes("\nkeep"));
    const command = pasteCommand(TAG, MERGE, [path]);
    const offered = parseAcceptRest(
      `${command.slice(TAG.length).trim().replace(REASON_PLACEHOLDER, "kept the base")}`,
    );
    assert.equal(offered.ok && offered.paths[0], path);
    const parsed = parseAcceptRest(`${MERGE} ${JSON.stringify(path)} -- kept the base`);
    assert.equal(parsed.ok && parsed.paths[0], path);
  });

  it("refuses a path that is not a finding, and all where it is not allowed", () => {
    const changes = [lost("src/widget.ts")];
    const wrong = acceptanceOf(changes, { merge: MERGE, paths: ["src/missing.ts"], whole: false });
    assert.equal(wrong.ok, false);
    if (!wrong.ok) assert.match(wrong.sentence, /src\/missing\.ts/u);
    const all = acceptanceOf(changes, { merge: MERGE, paths: ["all"], whole: true });
    assert.equal(all.ok, false);
    if (!all.ok) assert.match(all.sentence, /only for a merge that could not be compared/u);
    const named = acceptanceOf(
      [{ what: "not-judged", merge: MERGE, because: "no-common-commit" }],
      { merge: MERGE.slice(0, 12), paths: ["src/widget.ts"], whole: false },
    );
    assert.equal(named.ok, false);
    const taken = acceptanceOf(
      [{ what: "not-judged", merge: MERGE, because: "no-common-commit" }],
      { merge: MERGE.slice(0, 12), paths: ["all"], whole: true },
    );
    assert.deepEqual(taken, { ok: true, merge: MERGE, paths: ["all"], whole: true });
    const file = acceptanceOf([lost("all")], { merge: MERGE, paths: ["all"], whole: false });
    assert.deepEqual(file, { ok: true, merge: MERGE, paths: ["all"], whole: false });
    assert.equal(
      outstandingOf([lost("all")], [{ merge: MERGE, paths: ["all"], whole: true }]).length,
      1,
    );
    assert.equal(outstandingOf([lost("all")], [{ merge: MERGE, paths: ["all"] }]).length, 0);
  });

  it("parses a quoted path and refuses an empty reason", () => {
    const odd = parseAcceptRest(`${MERGE} "src/my widget.ts" -- because it was rewritten`);
    assert.equal(odd.ok && odd.paths[0], "src/my widget.ts");
    assert.equal(parseAcceptRest(`${MERGE} src/a.ts -- `).ok, false);
    const placeholder = parseAcceptRest(`${MERGE} src/a.ts -- ${REASON_PLACEHOLDER}`);
    assert.equal(placeholder.ok, false);
    if (!placeholder.ok) assert.match(placeholder.sentence, /the reason in words/u);
    assert.equal(parseAcceptRest(`${MERGE} all src/a.ts -- because`).ok, false);
    assert.equal(parseAcceptRest(`${MERGE} "all" -- the file`).ok && true, true);
    const quoted = parseAcceptRest(`${MERGE} "all" -- the file`);
    assert.equal(quoted.ok && quoted.whole, false);
    const bare = parseAcceptRest(`${MERGE} all -- could not compare`);
    assert.equal(bare.ok && bare.whole, true);
    const inside = parseAcceptRest(`${MERGE} "src/a -- b.ts" -- because it was rewritten`);
    assert.equal(inside.ok && inside.paths[0], "src/a -- b.ts");
    assert.equal(inside.ok && inside.reason, "because it was rewritten");
    assert.equal(parseAcceptRest(`${MERGE} "src/a -- b.ts -- no reason yet`).ok, false);
  });

  it("second person: the author, the maker of the merge, and a third person", () => {
    const commits = [{ sha: MERGE, accountIds: ["u-bob"] }];
    const base = { commits, merges: [MERGE] };
    assert.match(
      secondPersonSentence({ ...base, actorId: "u-alice", authorId: "u-alice" }) ?? "",
      /author of the pull request/u,
    );
    assert.match(
      secondPersonSentence({ ...base, actorId: "u-bob", authorId: "u-alice" }) ?? "",
      /author or committer of the merge/u,
    );
    assert.equal(secondPersonSentence({ ...base, actorId: "u-mona", authorId: "u-alice" }), null);
    assert.match(
      secondPersonSentence({ ...base, actorId: "u-mona", authorId: undefined }) ?? "",
      /author of the pull request could not be read/u,
    );
    assert.match(
      secondPersonSentence({
        actorId: "u-mona",
        authorId: "u-alice",
        commits: "unreadable",
        merges: [MERGE],
      }) ?? "",
      /commits of the pull request could not be read/u,
    );
    assert.match(
      secondPersonSentence({
        actorId: "u-mona",
        authorId: "u-alice",
        commits: [{ sha: MERGE, accountIds: [] }],
        merges: [MERGE],
      }) ?? "",
      /could not be read/u,
    );
  });

  it("a cut-off list stays outstanding after every named path is accepted", () => {
    const changes: BaseChange[] = [lost("src/a.ts"), { what: "more" }];
    assert.equal(
      outstandingOf(changes, [{ merge: MERGE, paths: ["src/a.ts"] }]).some(
        (item) => item.kind === "more",
      ),
      true,
    );
  });

  it("posts the offered command unchanged, and never takes its own notice as a command", () => {
    const path = 'docs/мой файл "a" `b`.md';
    const changes = [lost(path)];
    const blocker = blockedReason(changes);
    const notice: Notice = {
      kind: "gate-blocked",
      threadKey: "octo-org/widgets#7",
      head: HEAD,
      reason: blocker?.reason ?? "",
      what: "The pull request was not merged.",
      why: LOST_MESSAGE,
      actions: ["Resolve the condition above."],
    };
    const told = lostBaseNotice(
      notice,
      scan(changes),
      [],
      HEAD,
      DEFAULT_COMMAND_TAG_SET.acceptBaseLoss,
    );
    const body = renderNotice(told, {
      commandTags: Object.values(DEFAULT_COMMAND_TAG_SET),
      markerNamespace: "hail",
    });
    const command = pasteCommand(DEFAULT_COMMAND_TAG_SET.acceptBaseLoss, MERGE, [path]);
    assert.ok(body.includes(command), body);
    const rest = command
      .slice(DEFAULT_COMMAND_TAG_SET.acceptBaseLoss.length)
      .trim()
      .replace(REASON_PLACEHOLDER, "kept the base on purpose");
    const parsed = parseAcceptRest(rest);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.paths[0], path);
    for (const tag of Object.values(DEFAULT_COMMAND_TAG_SET)) {
      if (typeof tag !== "string") continue;
      assert.equal(mentionsTag(body, tag), false, tag);
    }
    const settings = {
      consent: { mode: "label" as const, label: "bot" },
      holdMarkers: ["bot:hold-merge"],
      tags: DEFAULT_COMMAND_TAG_SET,
      authz: {
        sources: {
          ...NO_ROLE_SOURCES,
          users: { contributor: ["u-alice"], maintainer: [], operator: [] },
        },
        matrix: DEFAULT_PERMISSION_MATRIX,
        edited: "ignore" as const,
      },
    };
    assert.deepEqual(commandsIn(body, settings), []);
    const facts = { authorFacts: { forgePermission: null, teams: [] }, editorFacts: null };
    const opted = { ok: true as const, value: { at: "2026-01-01T00:00:00.000Z" } };
    const asComment = (author: Actor): Comment => ({
      id: "c-notice",
      author,
      body,
      createdAt: "2026-01-02T00:00:00.000Z",
      edited: false,
    });
    const person = judgeCommand(
      "acceptBaseLoss",
      asComment({ login: "alice", id: "u-alice" }),
      facts,
      opted,
      settings,
    );
    const bot = judgeCommand(
      "acceptBaseLoss",
      asComment({ login: "hail-bot[bot]", id: "u-bot", isBot: true }),
      facts,
      opted,
      settings,
    );
    assert.equal(person.allowed, false);
    assert.equal(bot.allowed, false);
    if (!person.allowed) assert.equal(person.reason, "not-a-command");
    if (!bot.allowed) assert.equal(bot.reason, "not-a-command");
  });

  it("counts losses it cannot name, and all does not accept them", () => {
    const changes: BaseChange[] = [lost("src/a.ts"), { what: "unnamed", merge: MERGE, left: 2 }];
    const blocker = blockedReason(changes);
    assert.equal(blocker?.message, LOST_MESSAGE);
    assert.match(blocker?.reason ?? "", /^base-changes-lost-[0-9a-f]{12}$/u);
    const words = lostBaseWords(outstandingOf(changes, []), TAG);
    assert.match(words.why, /left out 2 changes that cannot all be named/u);
    assert.match(words.why, /repaired, or the setting changed/u);
    assert.match(words.actions.join("\n"), /Repair the merge, or change the setting/u);
    assert.equal(
      words.actions.some((line) => line.includes(" all ")),
      false,
    );
    assert.equal(
      judgeLostBase(scan(changes), HEAD, "block", [{ merge: MERGE, paths: ["src/a.ts"] }]).kind,
      "lost",
    );
    const all = acceptanceOf(changes, { merge: MERGE, paths: ["all"], whole: true });
    assert.equal(all.ok, false);
    const beside: BaseChange[] = [
      { what: "unnamed", merge: MERGE, left: 1 },
      { what: "not-judged", merge: MERGE, because: "no-common-commit" },
    ];
    const taken = acceptanceOf(beside, { merge: MERGE, paths: ["all"], whole: true });
    assert.equal(taken.ok, true);
    assert.equal(
      judgeLostBase(scan(beside), HEAD, "block", [{ merge: MERGE, paths: ["all"], whole: true }])
        .kind,
      "lost",
    );
    const remark = lostBaseRemark(
      scan([{ what: "unnamed", merge: MERGE, left: 3 }]),
      [],
      HEAD,
      TAG,
    );
    assert.equal(remark?.what, "This stops nothing.");
    assert.match(remark?.why ?? "", /left out 3 changes that cannot all be named/u);
    assert.equal(judgeLostBase(scan(beside), HEAD, "report", []).kind, "pass");
  });

  it("an older stored row that hid a plain loss does not pass by accepting all", () => {
    for (const because of ["path-not-readable", "too-many-files"]) {
      const changes: BaseChange[] = [{ what: "not-judged", merge: MERGE, because }];
      const blocker = blockedReason(changes);
      assert.equal(blocker?.message, LOST_MESSAGE);
      assert.match(blocker?.reason ?? "", /^base-changes-lost-[0-9a-f]{12}$/u);
      const words = lostBaseWords(outstandingOf(changes, []), TAG);
      assert.match(words.why, /left out changes that cannot all be named/u);
      assert.match(words.why, /repaired, or the setting changed/u);
      assert.equal(
        words.actions.some((line) => line.includes(TAG)),
        false,
      );
      const all = acceptanceOf(changes, { merge: MERGE, paths: ["all"], whole: true });
      assert.equal(all.ok, false);
      assert.equal(
        judgeLostBase(scan(changes), HEAD, "block", [{ merge: MERGE, paths: ["all"], whole: true }])
          .kind,
        "lost",
      );
    }
  });

  it("a whole acceptance that also names the file all clears that file", () => {
    assert.equal(
      outstandingOf([lost("all")], [{ merge: MERGE, paths: ["all"], whole: true, named: true }])
        .length,
      0,
    );
    assert.equal(
      outstandingOf(
        [lost("src/a.ts"), { what: "not-judged", merge: MERGE, because: "commit-gone" }],
        [{ merge: MERGE, paths: ["src/a.ts"], whole: true, named: true }],
      ).length,
      0,
    );
  });

  /** The notice as it is posted, then each offered command with a real reason. */
  function posted(changes: readonly BaseChange[]): string {
    const blocker = blockedReason(changes);
    const notice: Notice = {
      kind: "gate-blocked",
      threadKey: "octo-org/widgets#7",
      head: HEAD,
      reason: blocker?.reason ?? "",
      what: "The pull request was not merged.",
      why: LOST_MESSAGE,
      actions: ["Resolve the condition above."],
    };
    return renderNotice(lostBaseNotice(notice, scan(changes), [], HEAD, TAG), {
      commandTags: Object.values(DEFAULT_COMMAND_TAG_SET),
      markerNamespace: "hail",
    });
  }

  function offeredCommands(body: string): string[] {
    return [...body.matchAll(new RegExp(`\`(${TAG} [^\`]*)\``, "gu"))].flatMap((hit) =>
      hit[1] === undefined ? [] : [hit[1]],
    );
  }

  function roundTrip(changes: readonly BaseChange[]): string[] {
    const body = posted(changes);
    const found: string[] = [];
    for (const command of offeredCommands(body)) {
      assert.equal(command.includes("\n") || command.includes("\t"), false);
      const action = `Paste this comment and replace the reason: \`${command}\``;
      assert.ok(action.length <= 800, String(action.length));
      const at = command.lastIndexOf(REASON_PLACEHOLDER);
      assert.ok(at >= 0, command);
      const rest = `${command.slice(0, at)}kept the base on purpose`.slice(TAG.length).trim();
      const parsed = parseAcceptRest(rest);
      assert.equal(parsed.ok, true, command);
      if (!parsed.ok) continue;
      const taken = acceptanceOf(changes, parsed);
      assert.equal(taken.ok, true);
      if (taken.ok) found.push(...taken.paths);
    }
    return found;
  }

  it("the offered command still accepts the path after the notice is posted", () => {
    const groups = [
      [
        "src/@core/a.ts",
        "src/a  b.ts",
        " src/a.ts ",
        "src/a -- b.ts",
        "src/a`b.ts",
        'src/a"b.ts',
        "src\\a.ts",
        "src/<!--/a.ts",
      ],
      ["bot:off", "docs/файл.ts", "src/\u{1F642}.ts", "src/a\tb.ts", "src/a\nb.ts"],
    ];
    for (const group of groups) {
      const changes = group.map((path) => lost(path));
      const body = posted(changes);
      for (const tag of Object.values(DEFAULT_COMMAND_TAG_SET)) {
        if (typeof tag !== "string") continue;
        assert.equal(mentionsTag(body, tag), false, tag);
      }
      assert.deepEqual(roundTrip(changes), group);
      assert.equal(outstandingOf(changes, [{ merge: MERGE, paths: group }]).length, 0);
    }
    const long = Array.from(
      { length: 8 },
      (_, n) => `${"p".repeat(246)}${String(n).padStart(4, "0")}`,
    );
    assert.ok(long.every((path) => path.length === 250));
    const many = long.map((path) => lost(path));
    assert.equal(offeredCommands(posted(many)).length, 4);
    assert.deepEqual(roundTrip(many), long);
    assert.equal(outstandingOf(many, [{ merge: MERGE, paths: long }]).length, 0);
    const huge = " ".repeat(200);
    const mixed = [lost(huge), lost("src/ok.ts")];
    const mixedBody = posted(mixed);
    assert.match(mixedBody, /is too long to offer here/u);
    assert.match(mixedBody, /Write the command yourself, or repair the merge/u);
    assert.deepEqual(roundTrip(mixed), ["src/ok.ts"]);
  });
});
