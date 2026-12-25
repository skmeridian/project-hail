import { listShadowDecisions } from "../../core/shadowDecisionList.js";
import type { Due, ShadowListEntry } from "../../core/shadowDecisionList.js";
import type { ShadowOutcome, ShadowReason } from "../../core/shadowDecisions.js";
import type { ParsedArgs } from "../args.js";
import type { Command } from "../commands.js";
import { EXIT_OK, EXIT_USAGE } from "../commands.js";
import { SCHEMA, withDb } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";

const OUTCOMES: readonly ShadowOutcome[] = [
  "would-merge",
  "would-merge-if",
  "would-not-merge",
  "undecided",
];
const DEFAULT_SINCE = "30d";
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
const plain = (text: string): string => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
const time = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const short = (sha: string | null): string => (sha === null ? "-" : sha.slice(0, 12));

function named({ condition, reason, names }: ShadowReason): string {
  const who = names === undefined || names.length === 0 ? "" : ` (${names.join(", ")})`;
  return `${condition === "stop" || condition === reason ? "" : `${condition}: `}${reason}${who}`;
}

function dueText(due: Due): string {
  switch (due.kind) {
    case "job":
      return `next is ${due.job}, due ${time(due.at)}`;
    case "wait":
      return `waits: ${due.reason}${due.until === null ? "" : `, until ${time(due.until)}`}`;
    case "ended":
      return `left: ${due.reason}`;
    case "nothing":
      return `NOTHING IS DUE (last job ${due.lastJob ?? "none"})`;
  }
}

/** The columns of one line. Pure. */
export function columnsOf({ repo, number, currentHead, decision, due }: ShadowListEntry): string[] {
  const pr = `${repo}#${String(number)}`;
  if (decision === null) {
    return [pr, short(currentHead), "no decision yet", due === null ? "" : dueText(due), ""];
  }
  const { because, onlyIf } = decision;
  const why = [
    ...because.map(named),
    ...(onlyIf.length > 0 ? [`only if ${onlyIf.map(named).join(", ")}`] : []),
  ].join(", ");
  const later = due === null ? "" : `; head is now ${short(currentHead)}: ${dueText(due)}`;
  return [
    ...[pr, short(decision.headSha), decision.outcome],
    ...[`${why}${later}`, time(decision.decidedAt)],
  ];
}

/** One entry of `--json`. Pure. The shape is a contract with scripts. */
export function jsonOf(entry: ShadowListEntry): Record<string, unknown> {
  const { decision } = entry;
  return {
    ...{ thread: entry.threadKey, repo: entry.repo, number: entry.number },
    ...{ head: decision?.headSha ?? entry.currentHead, currentHead: entry.currentHead },
    ...{ commit: decision?.commitSha ?? null, outcome: decision?.outcome ?? null },
    ...{ because: decision?.because ?? [], onlyIf: decision?.onlyIf ?? [] },
    resolvedByFix: decision?.resolvedByFix ?? 0,
    ...{ review: decision?.review ?? null, external: decision?.external ?? null },
    notice: decision?.notice ?? null,
    ...{ firstAt: decision?.firstAt ?? null, decidedAt: decision?.decidedAt ?? null },
    decisions: decision?.decisions ?? 0,
    /** `job`, `wait`, `ended`, or `nothing` for one that is stuck; null when the current head has its decision. */
    due: entry.due,
  };
}

/** The last line: how many of each outcome, how many without one, and how many are stuck. Pure. */
export function countsOf(entries: readonly ShadowListEntry[]): string {
  const many = (test: (entry: ShadowListEntry) => boolean): string =>
    String(entries.filter(test).length);
  return [
    `${String(entries.length)} pull request(s)`,
    ...OUTCOMES.map((name) => `${many(({ decision }) => decision?.outcome === name)} ${name}`),
    `${many(({ decision }) => decision === null)} without a decision`,
    `${many(({ due }) => due?.kind === "nothing")} where nothing is due`,
  ].join(", ");
}

function table(rows: readonly string[][]): string {
  const widths = [0, 1, 2].map((i) => Math.max(0, ...rows.map((row) => row[i]?.length ?? 0)));
  return rows
    .map((row) => row.map((cell, i) => cell.padEnd(widths[i] ?? 0)))
    .map((row) => `${row.join("  ").trimEnd()}\n`)
    .join("");
}

/** The filters, or the sentence that says what is wrong with them. */
function filtersOf(flags: ParsedArgs["flags"], now: Date) {
  const { repo, outcome } = flags;
  const missing = flags["missing"] === true;
  if (missing && outcome !== undefined) {
    return "--missing lists pull requests without a decision, so it cannot be used with --outcome";
  }
  const text = flags["since"] ?? DEFAULT_SINCE;
  const since = typeof text === "string" ? parseSince(text, now) : null;
  if (since === null) return "--since takes days (7d), hours (24h) or a UTC date (2031-03-04)";
  return { ...{ missing, outcome, since }, ...(typeof repo === "string" ? { repo } : {}) };
}

/**
 * `hail decisions`: what Hail would have done with each pull request of a
 * repository in shadow mode, one line each, newest first.
 *
 * Exit codes: 0 whatever the decisions are, 1 when the database could not be
 * read, 2 for a wrong option.
 *
 * Invariants: it changes nothing and asks no code host; and every text of a
 * line is cleaned for a terminal.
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
    { name: "outcome", kind: "value", choices: OUTCOMES, help: "Only decisions with this outcome" },
    {
      ...{ name: "missing", kind: "boolean" },
      help: "Only pull requests whose current head has no decision",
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
    const { missing, outcome } = filters;
    return withDb(context, args, "decisions", async (db) => {
      const entries = (await listShadowDecisions(db, filters)).filter(
        ({ decision, due }) =>
          (!missing || due !== null) && (outcome === undefined || decision?.outcome === outcome),
      );
      if (args.flags["json"] === true) {
        context.stdout(`${JSON.stringify(entries.map(jsonOf), null, 2)}\n`);
        return EXIT_OK;
      }
      context.stdout(table(entries.map((entry) => columnsOf(entry).map(plain))));
      context.stdout(`${countsOf(entries)}\n`);
      return EXIT_OK;
    });
  },
};
