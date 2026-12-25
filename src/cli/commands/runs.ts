import { listAgentRuns } from "../../core/agentRunList.js";
import type { AgentRunEntry } from "../../core/agentRunList.js";
import { describeRun } from "../../core/runActivity.js";
import type { Command } from "../commands.js";
import { EXIT_OK, EXIT_USAGE } from "../commands.js";
import { SCHEMA, withDb } from "./breaker.js";
import { ENV_DATABASE_URL } from "./migrate.js";

const DEFAULT_LIMIT = "20";

/** Text from the database or a log, made safe for a terminal: no control, direction or other invisible character. */
export const plain = (text: string): string => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");

const time = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

function columnsOf(run: AgentRunEntry): string[] {
  const { id, threadKey, role, runner, startedAt } = run;
  return [id.slice(0, 8), threadKey, role, runner, time(startedAt), describeRun(run)].map(plain);
}

function table(rows: readonly string[][]): string {
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(0, ...rows.map((row) => row[i]?.length ?? 0)));
  return rows
    .map((row) => row.map((cell, i) => cell.padEnd(widths[i] ?? 0)))
    .map((row) => `${row.join("  ").trimEnd()}\n`)
    .join("");
}

/**
 * `hail runs [<pr>]`: agent runs, those still going first, then the latest.
 *
 * Exit codes: 0 also when there is none, 1 when the database could not be
 * read, 2 for a wrong option. It changes nothing.
 */
export const runsCommand: Command = {
  path: ["runs"],
  summary: `List agent runs and what they are doing (reads ${ENV_DATABASE_URL})`,
  positionals: [
    { name: "pr", required: false, help: "Only this pull request: owner/name#7, or 7" },
  ],
  flags: [
    {
      ...{ name: "limit", kind: "value", placeholder: "<n>" },
      help: `At most this many runs. Omitted: ${DEFAULT_LIMIT}`,
    },
    { name: "json", kind: "boolean", help: "Print a JSON array instead of lines" },
    SCHEMA,
  ],
  run: async (context, args) => {
    const most = args.flags["limit"] ?? DEFAULT_LIMIT;
    if (typeof most !== "string" || !/^[1-9]\d{0,3}$/u.test(most)) {
      context.stderr("hail: --limit takes a number from 1 to 9999\n");
      return EXIT_USAGE;
    }
    const of = args.positionals["pr"];
    return withDb(context, args, "runs", async (db) => {
      const limit = Number(most);
      const runs = await listAgentRuns(db, of === undefined ? { limit } : { limit, of });
      if (args.flags["json"] === true) {
        const said = runs.map((run) => ({ ...run, doing: describeRun(run) }));
        context.stdout(`${JSON.stringify(said, null, 2)}\n`);
      } else {
        context.stdout(runs.length === 0 ? "no agent run\n" : table(runs.map(columnsOf)));
      }
      return EXIT_OK;
    });
  },
};
