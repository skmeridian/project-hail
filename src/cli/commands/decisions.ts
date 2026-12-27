import { createBreakerStore } from "../../core/breakerStore.js";
import { looselyTyped } from "../../core/breakerClear.js";
import { listShadowDecisions } from "../../core/shadowDecisionList.js";
import type { Due, ShadowList, ShadowListEntry } from "../../core/shadowDecisionList.js";
import type {
  ShadowOutcome,
  ShadowReason,
  StoredShadowDecision,
} from "../../core/shadowDecisions.js";
import type { BreakerRecord } from "../../core/types.js";
import { scopeKey } from "../../pipeline/budget.js";
import type { ParsedArgs } from "../args.js";
import type { Command } from "../commands.js";
import { EXIT_OK, EXIT_USAGE } from "../commands.js";
import { safeJson } from "../untrustedText.js";
import { SCHEMA, withDb } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";

const OUTCOMES: readonly ShadowOutcome[] = [
  "would-merge",
  "would-merge-if",
  "would-not-merge",
  "undecided",
];
/** Said with every `would-merge-if`: something is open that nobody has answered. */
const NO_YES = "(not a yes)";
const DEFAULT_SINCE = "30d";
const DEFAULT_LIMIT = "100";
const UNIT_MS: Readonly<Record<string, number>> = { h: 3_600_000, d: 86_400_000 };

/** Reads `7d`, `24h`, or a UTC date `2031-03-04`; null for anything else. Pure. */
export function parseSince(text: string, now: Date): Date | null {
  const span = /^(\d{1,5})([hd])$/u.exec(text);
  if (span !== null) {
    return new Date(now.getTime() - Number(span[1]) * (UNIT_MS[span[2] ?? ""] ?? 0));
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  // A day that does not exist is either invalid or read as another one.
  return Number.isNaN(date.getTime()) || !date.toISOString().startsWith(text) ? null : date;
}

/** Text from the database, made safe for a terminal: no control, direction or other invisible character. */
export const plain = (text: string): string => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
/** A time to the minute, in UTC. */
export const time = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** The beginning of a commit, enough to tell it by. */
export const short = (sha: string | null): string => (sha === null ? "-" : sha.slice(0, 12));

function named({ condition, reason, names, missing }: ShadowReason): string {
  const said = missing ?? names?.join(", ") ?? "";
  const who = said === "" ? "" : ` (${said})`;
  return `${condition === "stop" || condition === reason ? "" : `${condition}: `}${reason}${who}`;
}

function dueText(due: Due): string {
  switch (due.kind) {
    case "job":
      return due.paused === true
        ? `next is ${due.job}, agents are paused, looks again ${time(due.at)}`
        : `next is ${due.job}, due ${time(due.at)}`;
    case "running":
      return due.silent
        ? `a worker took ${due.job} at ${time(due.since)} and gives NO SIGN OF LIFE since ${time(due.lastSign)}; another takes it when jobs.lease is over (5 minutes, unless configured)`
        : `${due.job} runs since ${time(due.since)}`;
    case "wait":
      return `waits: ${due.reason}${due.until === null ? "" : `, until ${time(due.until)}`}`;
    case "overdue":
      return `WAIT IS OVER${due.until === null ? "" : ` since ${time(due.until)}`}: ${due.reason}`;
    case "ended":
      return due.detail === "foreign-commit"
        ? "left: a commit that is not the listed bot's ends the opt-in, and so does a change of the branch"
        : `left: ${due.reason}`;
    case "nothing":
      return `NOTHING IS DUE (last job ${due.lastJob ?? "none"})`;
  }
}

/** Which commit was judged: the one on the code host, or a fix that shadow mode stored and did not push. */
const isStoredFix = ({ headSha, commitSha }: StoredShadowDecision): boolean =>
  commitSha !== headSha;
const judged = (decision: StoredShadowDecision): string =>
  isStoredFix(decision) ? `stored fix ${short(decision.commitSha)}` : "pushed head";

/** True when all that is open is the merge itself, which `merge.mode: manual` leaves to a person. */
const onlyAPersonMissing = ({ outcome, onlyIf }: StoredShadowDecision): boolean =>
  outcome === "would-merge-if" &&
  onlyIf.length > 0 &&
  onlyIf.every(({ condition, reason }) => condition === "merge-mode" && reason === "manual");

/** When a decision was made, and since when the pull request has been closed. */
const when = (decidedAt: Date | null, { closedAt }: ShadowListEntry): string =>
  [
    ...(decidedAt === null ? [] : [time(decidedAt)]),
    ...(closedAt === null ? [] : [`closed ${time(closedAt)}`]),
  ].join(", ");

/**
 * The columns of one line. Pure.
 *
 * Invariant: a line says which commit was judged, and a `would-merge-if`
 * says that it is no yes, so that neither is read as "would merge now".
 */
export function columnsOf(entry: ShadowListEntry): string[] {
  const { repo, number, currentHead, decision, outdated, due } = entry;
  const pr = `${repo}#${String(number)}`;
  const next = due === null ? "" : dueText(due);
  if (decision !== null) {
    const { because, onlyIf } = decision;
    const why = [
      ...because.map(named),
      ...(onlyIf.length > 0 ? [`open: ${onlyIf.map(named).join(", ")}`] : []),
    ].join(", ");
    const { outcome } = decision;
    const byHand = onlyAPersonMissing(decision);
    const note = byHand ? "(a person merges)" : NO_YES;
    const said = outcome === "would-merge-if" ? `${outcome} ${note}` : outcome;
    return [
      pr,
      short(decision.headSha),
      judged(decision),
      said,
      byHand ? "everything passed; merge.mode is manual" : why,
      when(decision.decidedAt, entry),
    ];
  }
  const line = [pr, short(currentHead), "-"];
  if (outdated === null) return [...line, "no decision yet", next, when(null, entry)];
  const was = `${outdated.outcome} was for ${short(outdated.headSha)} (${judged(outdated)})`;
  const state = currentHead === null ? "head unknown" : "outdated";
  return [...line, state, `${next}; ${was}`, when(outdated.decidedAt, entry)];
}

/** A decision in `--json`, of this command and of `hail decisions show`. Pure. */
export function jsonDecision(decision: StoredShadowDecision): Record<string, unknown> {
  const { because, onlyIf, resolvedByFix, review, external, notice, outcome } = decision;
  const { vulnerabilities = null } = decision;
  return {
    ...{ head: decision.headSha, commit: decision.commitSha },
    /** `pushed-head`, or `stored-fix`: `commit` was never on the code host. */
    judged: isStoredFix(decision) ? "stored-fix" : "pushed-head",
    ...{ outcome, because, onlyIf },
    ...{ resolvedByFix, review, external, vulnerabilities, notice, firstAt: decision.firstAt },
    ...{ decidedAt: decision.decidedAt, decisions: decision.decisions },
  };
}

const NO_DECISION = {
  ...{ commit: null, judged: null, outcome: null, because: [], onlyIf: [], resolvedByFix: 0 },
  ...{
    review: null,
    external: null,
    vulnerabilities: null,
    notice: null,
    firstAt: null,
    decidedAt: null,
    decisions: 0,
  },
};

/** One entry of `--json`. Pure. The shape is a contract with scripts. */
export function jsonOf(entry: ShadowListEntry): Record<string, unknown> {
  const { threadKey, repo, number, currentHead, closedAt, decision, outdated, due } = entry;
  return {
    ...{ thread: threadKey, repo, number },
    /** Hail does not know whether it was merged or only closed. */
    closedAt,
    ...(decision === null ? { head: currentHead, ...NO_DECISION } : jsonDecision(decision)),
    /**
     * The newest decision at an earlier head, or any one while `head` is null
     * because Hail does not know the current head. It is not in `outcome`,
     * which speaks of the current head only.
     */
    outdated: outdated === null ? null : jsonDecision(outdated),
    /** `job`, `running`, `wait`, `ended`, or for one that is stuck `overdue` (a wait that is over) or `nothing`; null when the current head has its decision. */
    due,
  };
}

/**
 * The last line: how many of each outcome at the current head, and the rest
 * apart, over all pull requests and not only those a filter found. Pure.
 */
export function countsOf(list: ShadowList): string {
  return [
    `${String(list.total)} pull request(s)${list.matching === list.total ? "" : ` (${String(list.matching)} found by the filter)`}`,
    ...OUTCOMES.map((name) => {
      const count = `${String(list.outcomes[name])} ${name}`;
      return name === "would-merge-if" ? `${count} ${NO_YES}` : count;
    }),
    `${String(list.outdated)} outdated`,
    `${String(list.headUnknown)} with an unknown head`,
    `${String(list.undecidedYet)} without a decision`,
    `${String(list.stuck)} stuck`,
  ].join(", ");
}

/** One line per pause that can hold up the listed pull requests, or nothing. Pure. */
export function pausesOf(open: readonly BreakerRecord[], repo?: string): string {
  return open
    .filter(
      ({ scope, scopeId }) =>
        scope !== "repo" || repo === undefined || scopeId.toLowerCase() === repo.toLowerCase(),
    )
    .map(({ scope, scopeId, reason, until }) => {
      const end = until === null ? "until a person clears it" : `until ${time(until)}`;
      return plain(`paused: ${scopeKey(scope, scopeId)} (${reason}) ${end}; see hail breaker list`);
    })
    .map((line) => `${line}\n`)
    .join("");
}

/** Says that the limit left lines out, or nothing. Pure. */
export function leftOut({ matching, entries }: ShadowList): string {
  const rest = matching - entries.length;
  return rest === 0
    ? ""
    : `${String(rest)} older one(s) not shown; use --limit, --repo or --since to see them\n`;
}

function table(rows: readonly string[][]): string {
  const widths = [0, 1, 2, 3].map((i) => Math.max(0, ...rows.map((row) => row[i]?.length ?? 0)));
  return rows
    .map((row) => row.map((cell, i) => cell.padEnd(widths[i] ?? 0)))
    .map((row) => `${row.join("  ").trimEnd()}\n`)
    .join("");
}

/** The filters, or the sentence that says what is wrong with them. */
function filtersOf(flags: ParsedArgs["flags"], now: Date) {
  const { repo } = flags;
  const outcome = OUTCOMES.find((name) => name === flags["outcome"]);
  const missing = flags["missing"] === true;
  if (missing && outcome !== undefined) {
    return "--missing lists pull requests without a decision, so it cannot be used with --outcome";
  }
  const text = flags["since"] ?? DEFAULT_SINCE;
  const since = typeof text === "string" ? parseSince(text, now) : null;
  if (since === null) return "--since takes days (7d), hours (24h) or a UTC date (2031-03-04)";
  const most = flags["limit"] ?? DEFAULT_LIMIT;
  const limit = typeof most === "string" && /^[1-9]\d{0,5}$/u.test(most) ? Number(most) : null;
  if (limit === null) return "--limit takes a number from 1 to 999999";
  return {
    ...{ missing, since, limit, now },
    ...(outcome === undefined ? {} : { outcome }),
    ...(typeof repo === "string" ? { repo } : {}),
  };
}

/**
 * `hail decisions`: what Hail would have done with each pull request of a
 * repository in shadow mode, one line each, newest first.
 *
 * Exit codes: 0 whatever the decisions are, 1 when the database could not be
 * read, 2 for a wrong option.
 *
 * Invariants: it changes nothing and asks no code host; and every text is made
 * safe for a terminal, in the lines and in the JSON.
 */
export const decisionsCommand: Command = {
  path: ["decisions"],
  summary: `List what Hail would have done in shadow mode (reads ${ENV_DATABASE_URL})`,
  positionals: [],
  flags: [
    { name: "repo", kind: "value", placeholder: "<owner/name>", help: "Only this repository" },
    {
      ...{ name: "since", kind: "value", placeholder: "<7d|24h|date>" },
      help: `Only what changed since then; a date is UTC. Omitted: ${DEFAULT_SINCE}`,
    },
    {
      name: "outcome",
      kind: "value",
      choices: OUTCOMES,
      help: "Only this outcome at the current head",
    },
    {
      ...{ name: "missing", kind: "boolean" },
      help: "Only pull requests whose current head has no decision",
    },
    {
      ...{ name: "limit", kind: "value", placeholder: "<n>" },
      help: `At most this many lines, newest first. Omitted: ${DEFAULT_LIMIT}`,
    },
    { name: "json", kind: "boolean", help: "Print a JSON array instead of lines" },
    SCHEMA,
  ],
  run: async (context, args) => {
    const filters = filtersOf(args.flags, context.clock.now());
    if (typeof filters === "string") {
      context.stderr(`hail: ${filters}\n`);
      return EXIT_USAGE;
    }
    return withDb(context, args, "decisions", async (db) => {
      const list = await listShadowDecisions(db, filters);
      const { clock } = context;
      const breakers = createBreakerStore(looselyTyped(db), () => clock.now());
      const pauses = pausesOf(await breakers.listOpen(clock.now()), filters.repo);
      if (args.flags["json"] === true) {
        context.stdout(`${safeJson(list.entries.map(jsonOf))}\n`);
        context.stderr(`${leftOut(list)}${pauses}`);
        return EXIT_OK;
      }
      context.stdout(table(list.entries.map((entry) => columnsOf(entry).map(plain))));
      context.stdout(`${leftOut(list)}${pauses}${countsOf(list)}\n`);
      return EXIT_OK;
    });
  },
};
