import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { statusOf } from "../../src/core/status.js";
import type { StatusFacts } from "../../src/core/status.js";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../../src/util/idleTimeout.js";

const NOW = new Date("2031-03-04T12:00:00Z");
/** The silence after which Hail itself ends a run, in minutes. */
const IDLE = DEFAULT_IDLE_TIMEOUT_MS / 60_000;
const ago = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);
const [OLD, HEAD] = ["1a".repeat(20), "2b".repeat(20)];

function facts(over: Partial<StatusFacts> = {}): StatusFacts {
  return {
    ...{ threadKey: "octo-org/widgets#12", repo: "octo-org/widgets", number: 12, head: HEAD },
    ...{ closedAt: null, shadow: false, optedInAt: ago(600), job: null, agent: null, wait: null },
    ...{ stop: null, gate: null, decision: null, lastJob: null, holds: null, off: null },
    ...{ reviews: [], done: [], polled: null, workerRunning: null },
    ...over,
  };
}
/** A stop as the notice of it is stored. */
const stopAt = (
  reason: string,
  at: Date,
  over: Partial<NonNullable<StatusFacts["stop"]>> = {},
): NonNullable<StatusFacts["stop"]> => ({
  ...{ reason, at, retryLimit: null, retryAtCeiling: false, extendedAt: null },
  ...over,
});
const job = (over: Partial<NonNullable<StatusFacts["job"]>> = {}) => ({
  ...{ kind: "run.internal-review", claimed: true, since: ago(5), dueAt: ago(6) },
  ...{ lastSign: ago(0), waitReason: null },
  ...over,
});
const decision = (
  outcome: "would-merge" | "would-merge-if" | "would-not-merge",
  ...codes: string[]
) => ({
  ...{ outcome, at: ago(9) },
  ...(outcome === "would-merge-if"
    ? { because: [], onlyIf: codes }
    : { because: codes, onlyIf: [] }),
});
const short = (over: Partial<StatusFacts>) => {
  const { state, who, certainty, since } = statusOf(facts(over), NOW);
  return [
    state,
    who,
    certainty,
    since === null ? null : (NOW.getTime() - since.getTime()) / 60_000,
  ];
};

describe("statusOf", () => {
  it("calls a pull request that a person switched off `off`, before everything but its end", () => {
    const off = { since: ago(90), notedAt: ago(80), byKnown: true, refusedOn: null };
    const rest = { job: job(), holds: { count: 1, since: ago(7) }, stop: stopAt("hold", ago(5)) };
    for (const shadow of [null, true, false]) {
      assert.deepEqual(short({ off, shadow, ...rest }), ["off", "nobody", "fact", 90]);
    }
    assert.equal(short({ off, closedAt: ago(1) })[0], "closed");
    const words = { retry: "", extend: "", unhold: "", clearReview: "", on: "/start" };
    const own = statusOf(facts({ off }), NOW, words);
    assert.equal(own.command, "comment on the pull request: /start");
    assert.equal(statusOf(facts({ off }), NOW).command, "comment on the pull request: bot:on");
  });

  it("says why a later `on` did not count, and only while the pull request is off", () => {
    const refusedOn = { reason: "on-hidden", at: ago(5) };
    const off = { since: ago(90), notedAt: ago(80), byKnown: true, refusedOn };
    const said = statusOf(facts({ off }), NOW).refusedOn;
    assert.deepEqual([said?.code, said?.at], ["on-hidden", ago(5)]);
    assert.match(said?.sentence ?? "", /hidden\. Write a new comment\.$/u);
    assert.equal(statusOf(facts({ off, closedAt: ago(1) }), NOW).refusedOn, null);
  });

  it("says what is not known about an `off`, and lists it all the same", () => {
    const off = { since: null, notedAt: ago(80), byKnown: false, refusedOn: null };
    const { state, since, unknown } = statusOf(facts({ off }), NOW);
    assert.deepEqual([state, since], ["off", null]);
    assert.deepEqual(unknown.slice(0, 2), ["when it was switched off", "who switched it off"]);
  });

  it("says who must act and since when, for each state", () => {
    const stop = stopAt("limit-pr-max-files", ago(90));
    const wait = { reason: "external-pending", since: ago(30), until: ago(-30) };
    assert.deepEqual(short({ stop }), ["needs-you", "maintainer", "fact", 90]);
    assert.deepEqual(short({ stop: { ...stop, reason: "kill-switch" } }).slice(0, 2), [
      "needs-you",
      "operator",
    ]);
    assert.deepEqual(
      short({ stop: { ...stop, reason: "merge-queued" } })[1],
      "maintainer",
      "a stop names a person",
    );
    assert.deepEqual(short({ job: job() }), ["working", "nobody", "fact", 5]);
    assert.deepEqual(short({ job: job({ claimed: false, dueAt: ago(1) }) }).slice(0, 2), [
      "queued",
      "nobody",
    ]);
    assert.deepEqual(
      short({ job: job({ claimed: false, dueAt: ago(-9), waitReason: "runners-paused" }) }).slice(
        0,
        2,
      ),
      ["paused", "operator"],
    );
    assert.deepEqual(short({ wait }), ["waiting", "nobody", "fact", 30]);
    const turn = { ...wait, reason: "merge-turn" };
    const cause = (front: { number: number; shared: boolean } | null) =>
      statusOf(facts({ wait: { ...turn, front } }), NOW).cause;
    assert.equal(
      cause({ number: 12, shared: true }),
      "It waits for #12, which changes the same files (`queue.conflict_order`).",
    );
    assert.equal(
      cause({ number: 12, shared: false }),
      "It waits for #12, which was ready first (`queue.conflict_order`).",
    );
    assert.match(cause(null), /^Another pull request for the same base branch was ready first/u);
    assert.deepEqual(short({ stop, holds: { count: 1, since: ago(7) } }), [
      "held",
      "maintainer",
      "fact",
      7,
    ]);
    assert.deepEqual(short({ shadow: null }), ["not-opted-in", "maintainer", "fact", null]);
    assert.deepEqual(short({ closedAt: ago(3) }), ["closed", "nobody", "fact", 3]);
  });

  it("takes a stop as over once a step was asked for after it", () => {
    const stop = stopAt("limit-pr-max-files", ago(90));
    const queued = (kind: string, since: Date) =>
      short({ stop, job: job({ kind, claimed: false, since, dueAt: ago(1) }) })[0];
    assert.equal(queued("run.fixer", ago(2)), "queued", "bot:fix leaves the stop standing");
    assert.equal(queued("run.merge", ago(200)), "needs-you", "a look that was planned before it");
    assert.equal(queued("pr.labeled", ago(2)), "needs-you", "an event may lead to nothing");
    assert.equal(queued("run.notice", ago(2)), "needs-you");
    assert.equal(short({ stop, job: job({ kind: "run.cleanup-workspace" }) })[0], "needs-you");
  });

  it("names a notice or a cleanup only when there is nothing else", () => {
    const notice = job({ kind: "run.notice", claimed: false, dueAt: ago(1) });
    const wait = { reason: "external-pending", since: ago(30), until: ago(-30) };
    const all = { shadow: true, job: notice };
    assert.equal(short({ ...all, wait })[0], "waiting");
    assert.equal(short({ ...all, decision: decision("would-merge") })[0], "ready");
    assert.equal(
      short({ ...all, wait: { ...wait, until: ago(20) } })[0],
      "queued",
      "it ends the wait",
    );
    assert.equal(statusOf(facts(all), NOW).cause, "Next is posting a notice.");
  });

  it("tells what is stuck for certain from what only looks so", () => {
    const over = { reason: "external-pending", since: ago(90), until: ago(20) };
    assert.deepEqual(short({}).slice(0, 3), ["stuck", "maintainer", "fact"], "nothing is planned");
    assert.deepEqual(short({ wait: over }), ["stuck", "operator", "fact", 20]);
    assert.equal(
      short({ wait: { ...over, until: ago(1) } })[0],
      "waiting",
      "a worker may still take it up",
    );
    assert.deepEqual(short({ job: job({ lastSign: ago(3) }) }), [
      "stuck",
      "operator",
      "assumption",
      3,
    ]);
    const agent = {
      ...{ startedAt: ago(40), lastOutputAt: ago(IDLE + 1), tool: null, idleLimitMs: null },
    };
    assert.deepEqual(short({ job: job(), agent }), ["stuck", "operator", "assumption", IDLE + 1]);
    assert.equal(
      short({ job: job(), agent: { ...agent, lastOutputAt: ago(IDLE - 1) } })[0],
      "working",
    );
    const own = { ...agent, idleLimitMs: (IDLE + 5) * 60_000 };
    assert.equal(short({ job: job(), agent: own })[0], "working", "the limit of its own run");
    const late = short({ job: job({ claimed: false, dueAt: ago(14) }) });
    assert.deepEqual(late, ["queued", "operator", "assumption", 14]);
    const why = (workerRunning: boolean | null) =>
      statusOf(facts({ job: job({ claimed: false, dueAt: ago(14) }), workerRunning }), NOW).cause;
    assert.match(why(null), /All are busy, or none is running\.$/u);
    assert.match(why(false), /No worker is running now\.$/u);
    assert.match(why(true), /A worker is running, so it is busy/u);
  });

  it("says what the agent does now, only while its worker gives signs, and no name that is not one word", () => {
    const doing = (name: string, sign = 0) =>
      statusOf(
        facts({
          job: job({ lastSign: ago(sign) }),
          agent: {
            ...{ startedAt: ago(12), lastOutputAt: ago(3), idleLimitMs: IDLE * 60_000 },
            tool: { name, since: ago(4) },
          },
        }),
        NOW,
      ).doing;
    assert.equal(
      doing("Bash"),
      `running Bash for 4 min; no sign for 3 min, is ended after ${String(IDLE)} min`,
    );
    assert.match(doing("rm -rf /srv/secret") ?? "", /^running other for 4 min/u);
    assert.equal(doing("Bash", 3), null, "a lost worker's agent does nothing that is known");
  });

  it("says merged only with a source, and never from a job that ended", () => {
    const at = ago(2);
    assert.match(
      statusOf(facts({ done: [{ what: "merged", head: HEAD, at }] }), NOW).cause,
      /^Hail merged it/u,
    );
    const polled = { at, state: "merged" };
    assert.match(statusOf(facts({ closedAt: at, polled }), NOW).cause, /The code host said so/u);
    assert.match(
      statusOf(facts({ closedAt: at }), NOW).cause,
      /does not know whether it was merged/u,
    );
    assert.equal(short({ lastJob: { reason: "merge-already-done", at } })[0], "stuck");
  });

  it("gives the conditions with their commit, and says which are not known", () => {
    const at = ago(4);
    const older = statusOf(facts({ gate: { head: OLD, at, reasons: ["checks-pending"] } }), NOW);
    assert.equal(older.gate?.forThisHead, false);
    const now = statusOf(facts({ gate: { head: HEAD, at, reasons: ["checks-pending"] } }), NOW);
    assert.equal(now.gate?.forThisHead, true);
    assert.match(statusOf(facts(), NOW).unknown.join(), /not looked at yet/u);
    assert.match(statusOf(facts({ head: null }), NOW).unknown.join(), /the current commit/u);
  });

  it("reads the decisions of shadow mode", () => {
    const at = (value: StatusFacts["decision"]) =>
      short({ shadow: true, decision: value }).slice(0, 2);
    assert.deepEqual(at(decision("would-merge")), ["ready", "nobody"]);
    assert.deepEqual(at(decision("would-merge-if", "manual")), ["ready", "maintainer"]);
    const unchecked = "unchecked-on-this-forge";
    assert.deepEqual(at(decision("would-merge-if", "manual", unchecked)), ["ready", "maintainer"]);
    assert.deepEqual(at(decision("would-merge-if", unchecked)), ["waiting", "maintainer"]);
    assert.deepEqual(at(decision("would-merge-if", "checks-pending", "manual")), [
      "waiting",
      "nobody",
    ]);
    assert.deepEqual(at(decision("would-not-merge", "threads-unresolved")), [
      "needs-you",
      "author",
    ]);
  });

  it("offers the command that moves it", () => {
    const command = (reason: string) =>
      statusOf(facts({ stop: stopAt(reason, ago(1)) }), NOW).command;
    assert.match(command("limit-pr-max-files") ?? "", /bot:extend$/u);
    assert.match(command("no-result") ?? "", /bot:retry$/u);
    assert.match(command("kill-switch") ?? "", /hail kill-switch off$/u);
    assert.match(command("base-changes-lost-0123456789ab") ?? "", /merge the base again/u);
    assert.doesNotMatch(command("base-changes-uncompared") ?? "", /bot:retry/u);
    assert.equal(statusOf(facts({ job: job() }), NOW).command, null);
  });

  it("names what lifts the limit that ruled a retry out, until an extension came after the notice", () => {
    const command = (over: Partial<NonNullable<StatusFacts["stop"]>>, reason = "no-result") =>
      statusOf(facts({ stop: stopAt(reason, ago(10), over) }), NOW).command ?? "";
    const perHead = { retryLimit: "limit-fix-max-rounds-per-head" };
    assert.match(command(perHead), /bot:extend$/u);
    assert.match(command({ ...perHead, extendedAt: ago(20) }), /bot:extend$/u, "an older one");
    assert.match(command({ ...perHead, extendedAt: ago(5) }), /bot:retry$/u);
    const ceiling = (retryLimit: string) => command({ retryLimit, retryAtCeiling: true });
    assert.match(ceiling("limit-fix-max-rounds-per-head"), /^push a new commit/u);
    assert.match(ceiling("limit-pr-max-changed-lines"), /^make the change smaller/u);
    assert.match(ceiling("limit-max-elapsed"), /^finish it by hand/u);
    assert.match(
      command(perHead, "kill-switch"),
      /kill-switch off$/u,
      "a retry was not its way out",
    );
  });

  it("names the repository's own words, and says when it has only the default ones", () => {
    const words = {
      retry: "/again",
      extend: "/more",
      unhold: "/go",
      clearReview: "/clear",
      on: "/start",
    };
    const stopped = (reason: string) => facts({ stop: stopAt(reason, ago(1)) });
    const held = facts({ holds: { count: 1, since: ago(1) } });
    for (const [given, word] of [
      ...([[stopped("no-result"), "/again"] as const, [stopped("size-limit"), "/more"]] as const),
      ...([[held, "/go"] as const, [stopped("changes-requested"), "/clear <review id>"]] as const),
    ]) {
      const own = statusOf(given, NOW, words);
      assert.ok(own.command?.includes(`: ${word}`), own.command ?? "none");
      assert.deepEqual([own.command?.includes("bot:"), own.defaultWord], [false, false]);
      const other = statusOf(given, NOW);
      assert.deepEqual([other.command?.includes(": bot:"), other.defaultWord], [true, true]);
    }
    const operator = statusOf(stopped("kill-switch"), NOW);
    assert.equal(operator.defaultWord, false, "no word of a comment in it");
    assert.ok(!statusOf(stopped("queue-changes-requested"), NOW).command?.includes("retry"));
  });
});
