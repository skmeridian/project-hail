import { parseThreadKey } from "../../util/threadKey.js";
import { plainVersion } from "../buildVersion.js";
import { ENV_FILE, ENV_INLINE, loadConfig } from "../../config/load.js";
import { configFor } from "../../config/resolve.js";
import { stopReminderMs } from "../compose/stopReminder.js";
import type { Db } from "../../core/db.js";
import { SILENT_WORKER_MS } from "../../core/status.js";
import type { CommandWords } from "../../core/status.js";
import { readStatus } from "../../core/statusRead.js";
import type { StatusEntry, StatusList } from "../../core/statusRead.js";
import type { IssueCommandWords } from "../../core/issueStatus.js";
import { SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";
import { TERMINAL_NOTICE_EFFECT } from "../../pipeline/handlers/common.js";
import { FIX_PUSH_EFFECT } from "../../pipeline/handlers/fixPush.js";
import { MERGE_EFFECT } from "../../pipeline/handlers/mergeIo.js";
import { ON_REFUSED_EFFECT } from "../../pipeline/handlers/refusedOn.js";
import { MERGE_LINE_EFFECT } from "../../pipeline/ordering/line.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_OK, EXIT_USAGE } from "../commands.js";
import { safeJson } from "../untrustedText.js";
import { SCHEMA, withDb } from "./breaker.js";
import { plain, short, time } from "./decisions.js";
import { ENV_DATABASE_URL } from "./migrate.js";
import { ACTS, issueJsonOf, issuesListText, issueTextsOf, spanOf } from "./statusIssues.js";

/** The connection string of an account that can read answers and nothing else (`deploy/postgres/reader.sql`). */
export const ENV_READ_DATABASE_URL = "HAIL_READ_DATABASE_URL";
/** The schema with the views of that account. */
const READER_SCHEMA = "hail_read";
const FULL_ACCESS = `this used ${ENV_DATABASE_URL}, which can change everything. For an AI assistant set ${ENV_READ_DATABASE_URL} instead (deploy/postgres/reader.sql)`;

/** The most lines of a list, so that an answer stays readable. */
const MAX_LINES = 50;
const COMMAND_NOTE = "default command words; the repository's settings may name others";
const NO_CONFIG =
  "the configuration could not be read, so commands are shown with their default words";

/** The verdicts and names that Hail itself gives, else a mark: nothing else may pass. */
const word = (text: string): string => (/^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(text) ? text : "?");

/** Whether a worker is running. One that signed in nowhere is still seen by the job it holds. Pure. */
export function workerOf({ entries, readAt, workers }: StatusList) {
  const { running, withAgent, stoppedCleanly } = workers;
  const signs = entries.flatMap(({ facts: { job } }) =>
    job?.claimed === true ? [job.lastSign ?? job.since] : [],
  );
  const held = signs.filter((sign) => readAt.getTime() - sign.getTime() <= SILENT_WORKER_MS);
  const lastSign = [
    ...signs,
    ...(workers.lastSign === null ? [] : [workers.lastSign]),
  ].reduce<Date | null>((last, sign) => (last === null || sign > last ? sign : last), null);
  const versions = workers.versions.map(plainVersion);
  const say = (state: "running" | "stopped" | "lost" | "unknown", note: string) => ({
    ...{ state, running, lastSign, note, versions },
  });
  if (running > 0) {
    const agents = withAgent ? "" : " None of them can run an AI agent, so reviews and fixes wait.";
    const listed = versions.length === 0 ? "unknown" : versions.join(", ");
    return say("running", `${String(running)} worker(s) running. Versions: ${listed}.${agents}`);
  }
  if (held.length > 0) return say("running", "A worker is at work.");
  if (workers.lastSign === null) {
    return say("unknown", "Unknown: no worker has signed in. One of an older version does not.");
  }
  const ago = `${spanOf(workers.lastSign, readAt)} ago`;
  return stoppedCleanly
    ? say(
        "stopped",
        `No worker is running. The last one was stopped or was done ${ago}. That is normal when Hail runs on a schedule.`,
      )
    : say("lost", `No worker is running. The last one fell silent ${ago} without stopping.`);
}

/** One pull request for `--json`. Pure. The shape is a contract with scripts and assistants. */
export function jsonOf({ facts, status }: StatusEntry): Record<string, unknown> {
  const { head, shadow } = facts;
  const base = {
    pr: facts.threadKey,
    state: status.state,
    mode: shadow === null ? null : shadow ? "shadow" : "live",
    whoActs: status.who,
    cause: status.cause,
    causeCode: status.code,
    certainty: status.certainty,
    since: status.since,
  };
  // Of a pull request that did not ask for Hail, nothing more is said.
  if (status.state === "not-opted-in") return base;
  return {
    ...base,
    doing: status.doing,
    next: status.next,
    command: status.command,
    ...(status.defaultWord ? { commandNote: COMMAND_NOTE } : {}),
    head,
    /** When the code host's answer behind `head` was last renewed, by polling; null without polling. */
    repositoryPolledAt: facts.polled?.at ?? null,
    against: status.gate,
    reviews: facts.reviews.map(({ source, verdict, head: at, at: when }) => ({
      ...{ source: word(source), verdict: word(verdict), head: at, forThisHead: at === head },
      at: when,
    })),
    /** Only what really happened. Empty in shadow mode. */
    doneByHail: facts.done,
    holds: facts.holds?.count ?? 0,
    refusedOn: status.refusedOn,
    unknown: status.unknown,
  };
}

/** One pull request for people. The first two lines are the answer. Pure. */
export function textOf({ facts, status }: StatusEntry, now: Date): string {
  const { head, shadow } = facts;
  const { since, gate, next } = status;
  const looks = status.certainty === "assumption" ? "It looks like this: " : "";
  const age = since === null ? "" : `Since ${time(since)} (${spanOf(since, now)}). `;
  const lines = [
    `${facts.threadKey}: ${ACTS[status.who]}. ${looks}${status.cause}`,
    `${age}${status.command === null ? "" : `To move it, ${status.command}`}`.trim(),
  ];
  if (status.state === "not-opted-in") return `${lines[0] ?? ""}\n`;
  if (status.defaultWord) lines.push(`(${COMMAND_NOTE})`);
  if (shadow === true) lines.push("Shadow mode: Hail changes nothing on the code host.");
  if (status.doing !== null) lines.push(`The agent now: ${status.doing}`);
  const on = status.refusedOn;
  if (on !== null) lines.push(`Since then ${time(on.at)}: ${on.sentence}`);
  const at = next?.at == null ? "" : `, due ${time(next.at)}`;
  if (next !== null) lines.push(`Next: ${next.step}${at}`);
  if (gate !== null) {
    const which = gate.forThisHead ? "this commit" : `the older commit ${short(gate.head)}`;
    const all = gate.reasons.map(({ sentence }) => sentence).join(" ");
    lines.push(`Against the merge, for ${which}: ${all === "" ? "nothing" : all}`);
  }
  for (const review of facts.reviews) {
    const which = review.head === head ? "this commit" : `the older commit ${short(review.head)}`;
    lines.push(`Review by ${word(review.source)}: ${word(review.verdict)}, for ${which}`);
  }
  for (const done of facts.done) {
    const what = done.what === "merged" ? "merged it at" : "pushed the fix";
    lines.push(`Hail ${what} ${short(done.head)}, ${time(done.at)}`);
  }
  lines.push(
    `State: ${status.state}. Commit ${short(head)}. Read ${time(now)}.`,
    status.unknown.length === 0 ? "" : `Not known: ${status.unknown.join("; ")}`,
  );
  return `${lines.filter((line) => line !== "").join("\n")}\n`;
}

/** How many of the entries have been switched off for longer than `after` allows. Pure. */
export function longOff({ entries, readAt }: StatusList, after: number): number {
  return entries.filter(
    ({ facts: { off }, status }) =>
      status.state === "off" && off !== null && readAt.getTime() - off.notedAt.getTime() > after,
  ).length;
}

/**
 * The list for people: how many in each state, then a line for each. Pure.
 *
 * @param offAfter `notices.stop_reminder` in milliseconds; null: never named.
 */
export function listOf(list: StatusList, offAfter: number | null): string {
  const { entries, readAt, total, counts } = list;
  const states = [...counts].map(([state, count]) => `${String(count)} ${state}`).join(", ");
  const rows = entries.slice(0, MAX_LINES).map(({ facts, status }) => {
    const looks = status.certainty === "assumption" ? "It looks like this: " : "";
    const since = status.since === null ? "" : `, for ${spanOf(status.since, readAt)}`;
    const mode = facts.shadow === true ? " (shadow)" : "";
    return `${facts.threadKey}${mode}  ${status.state}${since}: ${ACTS[status.who]}. ${looks}${status.cause}\n`;
  });
  const rest = total - rows.length;
  const old = offAfter === null ? 0 : longOff(list, offAfter);
  const forLong =
    old === 0
      ? ""
      : ` Switched off for more than ${spanOf(new Date(0), new Date(offAfter ?? 0))}: ${String(old)}.`;
  return [
    `${String(total)} open pull request(s)${states === "" ? "" : `: ${states}`}.${forLong} Read ${time(readAt)}.\n`,
    `${workerOf(list).note}\n`,
    ...rows,
    ...(rest > 0 ? [`${String(rest)} more not shown; use --repo to see fewer\n`] : []),
  ].join("");
}

/** The thread key that the arguments name, null for the list, or undefined for one that names nothing. Pure. */
export function threadKeyOf(pr: string | undefined, repo: unknown): string | null | undefined {
  if (pr === undefined) return null;
  const named = parseThreadKey(pr);
  // The database holds numbers up to this one, and no code host counts further.
  if (named !== null) return named.number <= 2_147_483_647 ? pr : undefined;
  const number = /^#?([1-9]\d{0,9})$/u.exec(pr)?.[1];
  return number === undefined || typeof repo !== "string" ? undefined : `${repo}#${number}`;
}

/** What an answer takes from the configuration. */
interface Told {
  /** The command words of a repository; null when nobody can say. */
  readonly words: (repo: string) => CommandWords | null;
  readonly issueWords: (repo: string) => IssueCommandWords | null;
  /** After how many milliseconds an `off` counts as standing for long; null: never. */
  readonly offAfter: number | null;
}
/** The default of `notices.stop_reminder`. */
const NOTHING_TOLD: Told = { words: () => null, issueWords: () => null, offAfter: 3 * 86_400_000 };

/**
 * The command words of each repository and `notices.stop_reminder`, from the
 * configuration when there is one here. An assistant often has none; then
 * the words are nobody's (null) and the time is the default.
 *
 * Invariant: these are the words Hail listens to, as `composeHandlerDeps`
 * hands them out.
 */
async function toldBy({ env, files, stderr }: CliContext, path: string | undefined): Promise<Told> {
  try {
    const { config } = await loadConfig({ env, files, ...(path === undefined ? {} : { path }) });
    const words = (repo: string): CommandWords | null => {
      const own = configFor(config, repo);
      if (own === undefined || own === null) return null;
      const { retry, extend, unhold, clear_review: clearReview } = own.commands;
      return { retry, extend, unhold, clearReview, on: own.consent.on };
    };
    const issueWords = (repo: string): IssueCommandWords | null => {
      const own = configFor(config, repo);
      return own === undefined || own === null
        ? null
        : { answer: own.commands.answer, approve: own.commands.approve };
    };
    return { words, issueWords, offAfter: stopReminderMs(config) };
  } catch {
    // Without a word when nobody named a configuration: there need not be one.
    const named = [path, env[ENV_FILE], env[ENV_INLINE]].some((one) => (one ?? "") !== "");
    if (named) stderr(`hail: ${NO_CONFIG}\n`);
    return NOTHING_TOLD;
  }
}

/**
 * `hail status [<pr>]`: how pull requests and issues stand, for people and for
 * their assistants (`skills/hail-status`).
 *
 * Exit codes: 0 whatever the answer is, 1 when the database could not be
 * read, 2 when the pull request is not named so that it can be found.
 *
 * Invariants: it changes nothing and asks no code host (`readStatus`); it
 * says so whenever it used the full database URL; and it prints no text of a
 * pull request, a person, a log or an agent.
 */
export const statusCommand: Command = {
  path: ["status"],
  summary: `Say how the pull requests stand: who must act, why and since when (reads ${ENV_READ_DATABASE_URL}, else ${ENV_DATABASE_URL})`,
  positionals: [
    {
      name: "pr",
      required: false,
      help: "One pull request, such as octo-org/widgets#12, or 12 with --repo. Omitted: all open ones",
    },
  ],
  flags: [
    { name: "repo", kind: "value", placeholder: "<owner/name>", help: "Only this repository" },
    { name: "json", kind: "boolean", help: "Print JSON instead of lines" },
    {
      name: "config",
      kind: "value",
      placeholder: "<file>",
      help: "The configuration, for the command words of each repository. Omitted: HAIL_CONFIG, HAIL_CONFIG_FILE, then hail.config.yaml",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const { repo, config } = args.flags;
    const threadKey = threadKeyOf(args.positionals["pr"], repo);
    if (threadKey === undefined) {
      context.stderr("hail: name the pull request as <owner>/<name>#<number>, or add --repo\n");
      return EXIT_USAGE;
    }
    const { words, issueWords, offAfter } = await toldBy(
      context,
      typeof config === "string" ? config : undefined,
    );
    const url = context.env[ENV_READ_DATABASE_URL]?.trim() ?? "";
    const reader = url === "" ? undefined : { connectionString: url, schema: READER_SCHEMA };
    const named = threadKey === null ? null : parseThreadKey(threadKey);
    const issue =
      named === null
        ? null
        : {
            ...{ repo: named.repo, number: named.number },
            ...(named.forgeId === undefined ? {} : { forge: named.forgeId }),
          };
    const work = async (db: Db): Promise<number> => {
      if (reader === undefined) context.stderr(`hail: ${FULL_ACCESS}\n`);
      const list = await readStatus(
        db,
        {
          repos: null,
          ...(threadKey === null ? {} : { threadKey }),
          ...(typeof repo === "string" ? { repo } : {}),
          ...(issue === null ? {} : { issue }),
        },
        {
          ...{ terminal: TERMINAL_NOTICE_EFFECT, merge: MERGE_EFFECT, fixPush: FIX_PUSH_EFFECT },
          ...{ shadowFlag: SHADOW_EFFECT_FLAG, onRefused: ON_REFUSED_EFFECT },
          line: MERGE_LINE_EFFECT,
        },
        words,
        issueWords,
      );
      const { entries, readAt, total } = list;
      if (args.flags["json"] === true) {
        const shown = entries.slice(0, MAX_LINES);
        const answer = {
          ...{ schema: 1, readAt, total, shown: shown.length },
          access: reader === undefined ? "full" : "read-only",
          ...(threadKey === null
            ? {
                counts: Object.fromEntries(list.counts),
                issueTotal: list.issueTotal,
                /** Of the issues that were read, how many in each state. */
                issueCounts: Object.fromEntries(list.issueCounts),
                /** Of those that are `off`, how many for longer than `notices.stop_reminder`. */
                offForLong: offAfter === null ? null : longOff(list, offAfter),
              }
            : { asked: threadKey, found: shown.length > 0 || list.issues.length > 0 }),
          worker: workerOf(list),
          pullRequests: shown.map(jsonOf),
          issues: list.issues.slice(0, MAX_LINES).map(issueJsonOf),
        };
        context.stdout(`${safeJson(answer)}\n`);
        return EXIT_OK;
      }
      if (threadKey === null) {
        const { issues, issueTotal, issueCounts } = list;
        const more = issuesListText(issues, issueTotal, issueCounts, readAt, MAX_LINES);
        context.stdout(safeLines(`${listOf(list, offAfter)}${more}`));
        return EXIT_OK;
      }
      // One number is a pull request, an issue, or on some code hosts both.
      const found = [
        ...entries.slice(0, 1).map((one) => textOf(one, readAt)),
        ...issueTextsOf(list.issues, readAt),
      ];
      context.stdout(
        found.length > 0
          ? safeLines(found.join("\n"))
          : `Hail has no record of ${plain(threadKey)}.\n`,
      );
      return EXIT_OK;
    };
    return withDb(context, args, "status", work, reader);
  },
};

const safeLines = (text: string): string => text.split("\n").map(plain).join("\n");
