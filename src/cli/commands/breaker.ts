import { clearBreaker, looselyTyped } from "../../core/breakerClear.js";
import { createBreakerStore } from "../../core/breakerStore.js";
import type { Db } from "../../core/db.js";
import type { BreakerRecord, BudgetScope } from "../../core/types.js";
import { scopeKey } from "../../pipeline/budget.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../pipeline/handlers/common.js";
import { MENTION_EFFECT } from "../../pipeline/handlers/postNotice.js";
import type { FlagSpec, ParsedArgs } from "../args.js";
import { quoteArg } from "../args.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "../commands.js";
import { ENV_DATABASE_URL, databaseUrl, describeFailure } from "./migrate.js";

/** `--schema`, for the commands an operator runs against the database. */
export const SCHEMA: FlagSpec = {
  name: "schema",
  kind: "value",
  placeholder: "<name>",
  help: "Postgres schema to use. Omitted: the role's default",
};

/** Not `run`: the budget policy never pauses a single run, and nothing would be held up by it. */
const SCOPES: readonly BudgetScope[] = ["runner", "repo", "thread", "global"];

/** Reads `runner:<id>`, `repo:<slug>`, `thread:<key>` or `global`; null for anything else. */
export function parseScope(
  text: string,
): { readonly scope: BudgetScope; readonly scopeId: string } | null {
  if (text === "global") return { scope: "global", scopeId: "" };
  const colon = text.indexOf(":");
  const scope = SCOPES.find((name) => name === text.slice(0, Math.max(0, colon)));
  const scopeId = text.slice(colon + 1);
  return scope === undefined || scope === "global" || scopeId === "" ? null : { scope, scopeId };
}

/** Who runs the command: `--by`, or the operating system's user name. Null when neither is usable. */
export function actorOf(context: Pick<CliContext, "env">, by: string | true | undefined) {
  const { USER, LOGNAME, USERNAME } = context.env;
  const name = (typeof by === "string" ? by : (USER ?? LOGNAME ?? USERNAME ?? "")).trim();
  return /^[^\p{Cc}]{1,100}$/u.test(name) ? `cli:${name}` : null;
}

/** Text from the database, made safe for a terminal. */
const plain = (text: string): string => text.replace(/\p{Cc}/gu, "?");

function endOf(breaker: BreakerRecord): string {
  if (breaker.until !== null) return `ends ${breaker.until.toISOString()}`;
  if (breaker.nextProbeAt !== null) return `next probe ${breaker.nextProbeAt.toISOString()}`;
  return "until cleared";
}

/**
 * Runs `work` on a connection of its own and reports a failure by its kind
 * only. `reader` is used in place of the full database URL when it is given.
 */
export async function withDb(
  context: CliContext,
  args: ParsedArgs,
  name: string,
  work: (db: Db) => Promise<number>,
  reader?: { readonly connectionString: string; readonly schema: string },
): Promise<number> {
  const connectionString = reader?.connectionString ?? databaseUrl(context);
  if (connectionString === null) return EXIT_FAILURE;
  const schema = args.flags["schema"] ?? reader?.schema;
  let db;
  try {
    db = context.connectDb({
      connectionString,
      maxConnections: 1,
      ...(typeof schema === "string" ? { schema } : {}),
    });
  } catch {
    context.stderr("hail: --schema must be a lowercase identifier\n");
    return EXIT_FAILURE;
  }
  try {
    return await work(db);
  } catch (error) {
    context.stderr(`hail: ${name} failed (${describeFailure(error)})\n`);
    return EXIT_FAILURE;
  } finally {
    await db.close().catch(() => undefined);
  }
}

/** `hail breaker list`: every open breaker, one per line, oldest first. Changes nothing. */
export const breakerListCommand: Command = {
  path: ["breaker", "list"],
  summary: `List what is paused, why and until when (reads ${ENV_DATABASE_URL})`,
  positionals: [],
  flags: [SCHEMA],
  run: (context, args) =>
    withDb(context, args, "breaker list", async (db) => {
      const now = new Date();
      const open = await createBreakerStore(looselyTyped(db), () => now).listOpen(now);
      if (open.length === 0) context.stdout("nothing is paused\n");
      for (const breaker of open) {
        const fields = [
          plain(scopeKey(breaker.scope, breaker.scopeId)),
          plain(breaker.reason),
          `since ${breaker.openedAt.toISOString()}`,
          endOf(breaker),
        ];
        context.stdout(`${fields.join("  ")}\n`);
      }
      return EXIT_OK;
    }),
};

/**
 * `hail breaker clear <scope>`: ends a pause and queues the waiting pull
 * requests again.
 *
 * Exit codes: 0 when a breaker was closed, 1 when none was open there or the
 * database failed, 2 when the scope is not one.
 *
 * Invariant: who cleared it is stored in the audit table and not printed.
 */
export const breakerClearCommand: Command = {
  path: ["breaker", "clear"],
  summary: `End a pause and queue the waiting pull requests again (reads ${ENV_DATABASE_URL})`,
  positionals: [
    {
      name: "scope",
      required: true,
      help: "runner:<id>, repo:<slug>, thread:<key> or global, as `hail breaker list` prints it",
    },
  ],
  flags: [
    {
      name: "by",
      kind: "value",
      placeholder: "<name>",
      help: "Who clears it, for the audit table. Omitted: the operating system's user name",
    },
    SCHEMA,
  ],
  run: async (context, args) => {
    const text = args.positionals["scope"] ?? "";
    const target = parseScope(text);
    if (target === null) {
      context.stderr(
        `hail: ${quoteArg(text)} is not a scope; use runner:<id>, repo:<slug>, thread:<key> or global\n`,
      );
      return EXIT_USAGE;
    }
    const actor = actorOf(context, args.flags["by"]);
    if (actor === null) {
      context.stderr("hail: say who clears it with --by <name>\n");
      return EXIT_USAGE;
    }
    return withDb(context, args, "breaker clear", async (db) => {
      const cleared = await clearBreaker(db, target, actor, new Date(), {
        notice: NOTICE_EFFECT,
        terminal: TERMINAL_NOTICE_EFFECT,
        mention: MENTION_EFFECT,
      });
      if (cleared === null) {
        context.stderr(`hail: nothing is paused at ${quoteArg(text)}; see \`hail breaker list\`\n`);
        return EXIT_FAILURE;
      }
      context.stdout(
        `cleared ${plain(text)}: ${String(cleared.woken)} waiting job(s) due now, ` +
          `${String(cleared.revived)} ended job(s) queued again\n`,
      );
      return EXIT_OK;
    });
  },
};
