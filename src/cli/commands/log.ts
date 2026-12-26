import { listAgentRuns } from "../../core/agentRunList.js";
import type { AgentRunEntry } from "../../core/agentRunList.js";
import type { Db } from "../../core/db.js";
import { describeRun } from "../../core/runActivity.js";
import { quoteArg } from "../args.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../commands.js";
import { SCHEMA, withDb } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";
import { plain } from "./runs.js";

const DEFAULT_LINES = "200";
/** How often `--follow` looks at the file. */
const FOLLOW_MS = 1_000;
/** Every how many looks `--follow` asks the database whether the run ended without an end line. */
const ASK_EVERY = 10;
/** What the first line of every run log says after its time. A file without it is not printed. */
const HEADER = /^\S+ # hail transcript /u;
const END = /^\S+ # end /u;

/** Splits what was read into whole lines, keeping an unfinished last one for the next read. CRLF-safe. */
class LineFeed {
  private rest = "";
  private readonly decoder = new TextDecoder();

  push(bytes: Uint8Array): string[] {
    const lines = (this.rest + this.decoder.decode(bytes, { stream: true })).split(/\r?\n/u);
    this.rest = lines.pop() ?? "";
    return lines;
  }
}

/** One line for the terminal; tabs stay. */
const shown = (line: string): string => `${line.split("\t").map(plain).join("\t")}\n`;

/** Prints new lines until the log's end line, a stop request, or the end of the run. */
async function follow(
  context: CliContext,
  db: Db,
  run: AgentRunEntry,
  file: string,
  feed: LineFeed,
  offset: number,
): Promise<void> {
  const stop = new AbortController();
  const forget = context.onStop(() => stop.abort());
  let at = offset;
  try {
    for (let look = 1; ; look += 1) {
      await context.clock.sleep(FOLLOW_MS, stop.signal).catch(() => undefined);
      if (stop.signal.aborted) return;
      let over = false;
      if (look % ASK_EVERY === 0) {
        // Asked before the read, so that what the run wrote last is still printed.
        const [now] = await listAgentRuns(db, { of: run.id, limit: 1 });
        over = now === undefined || now.finishedAt !== null || !now.supervised;
      }
      const bytes = await context.readFrom(file, at);
      if (bytes === null) return;
      at += bytes.byteLength;
      const lines = feed.push(bytes);
      for (const line of lines) context.stdout(shown(line));
      if (over || lines.some((line) => END.test(line))) return;
    }
  } finally {
    forget();
  }
}

/**
 * `hail log <run or pr>`: the log of an agent run on this host; for a pull
 * request, of the run that is going or else of its latest.
 *
 * Exit codes: 0 when the log was printed, 1 when there is none to print here
 * (it says why and where it is), 2 for a wrong option.
 *
 * Invariants: it changes nothing; no control character reaches the terminal;
 * and it prints a file only when its first line is that of a run log, so a
 * wrong path in the database shows no other file.
 */
export const logCommand: Command = {
  path: ["log"],
  summary: `Show the log of an agent run on this host (reads ${ENV_DATABASE_URL})`,
  positionals: [
    {
      ...{ name: "run or pr", required: true },
      help: "A run's id as `hail runs` shows it, or a pull request: owner/name#7, or 7",
    },
  ],
  flags: [
    { name: "follow", kind: "boolean", help: "Go on printing until the run ends" },
    {
      ...{ name: "lines", kind: "value", placeholder: "<n>" },
      help: `Print the last <n> lines. Omitted: ${DEFAULT_LINES}`,
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const most = args.flags["lines"] ?? DEFAULT_LINES;
    if (typeof most !== "string" || !/^[1-9]\d{0,6}$/u.test(most)) {
      context.stderr("hail: --lines takes a number from 1 to 9999999\n");
      return EXIT_USAGE;
    }
    const of = args.positionals["run or pr"] ?? "";
    return withDb(context, args, "log", async (db) => {
      const refuse = (why: string): number => {
        context.stderr(`hail: ${why}\n`);
        return EXIT_FAILURE;
      };
      const [run] = await listAgentRuns(db, { of, limit: 1 });
      if (run === undefined) return refuse(`no agent run for ${quoteArg(of)}; see: hail runs`);
      const file = run.logPath;
      if (file === null) return refuse("this run kept no log");
      if (run.host !== context.hostname) {
        return refuse(`the log is on the host ${plain(run.host)}: ${plain(file)}`);
      }
      const bytes = await context.readFrom(file, 0);
      if (bytes === null) {
        return refuse("the log is not there; cleanup.transcripts says how long logs are kept");
      }
      const feed = new LineFeed();
      const lines = feed.push(bytes);
      if (!HEADER.test(lines[0] ?? "")) return refuse("the file is not the log of an agent run");
      const { id, threadKey, role, runner } = run;
      context.stderr(`${plain(`${id}  ${threadKey}  ${role}  ${runner}  ${describeRun(run)}`)}\n`);
      const left = lines.length - Number(most);
      if (left > 0) context.stderr(`(${String(left)} earlier line(s) not shown; use --lines)\n`);
      for (const line of lines.slice(-Number(most))) context.stdout(shown(line));
      if (args.flags["follow"] === true && !lines.some((line) => END.test(line))) {
        await follow(context, db, run, file, feed, bytes.byteLength);
      }
      return EXIT_OK;
    });
  },
};
