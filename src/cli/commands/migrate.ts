import { MigrationRefusedError, migrate } from "../../core/migrate.js";
import { TransientError } from "../../core/types.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";

/** Environment variable holding the Postgres connection string. Its value is a credential and is never printed. */
export const ENV_DATABASE_URL = "HAIL_DATABASE_URL";

/** Nothing listens there, or nobody knows the name. */
const NO_ANSWER = new Set([
  ...["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND"],
  ...["EAI_AGAIN", "ETIMEDOUT"],
]);

/** What the driver says when no connection was made in time. It gives no code then. */
const CONNECT_TIMEOUT =
  /^(?:timeout expired|timeout exceeded when trying to connect|Connection terminated due to connection timeout)$/u;

/** The code an error carries, when it is a plain word. */
function codeOf(error: unknown): string | null {
  const code: unknown =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/u.test(code) ? code : null;
}

/** What a code of the driver or of Postgres means for the one setting that names the database, or null. */
function databaseProblem(code: string | null, error: unknown): string | null {
  if (code === "28P01" || code === "28000") {
    return `the database refused the user or the password in ${ENV_DATABASE_URL}, ${code}`;
  }
  if (code === "3D000") {
    return `the database named in ${ENV_DATABASE_URL} does not exist on that server, ${code}`;
  }
  const late = error instanceof Error && CONNECT_TIMEOUT.test(error.message);
  if (late || (code !== null && NO_ANSWER.has(code))) {
    return `no database answers at the host and port in ${ENV_DATABASE_URL}, ${code ?? "timed out"}`;
  }
  return null;
}

/**
 * Describes a failure without its message: a driver's message can quote a
 * host name, a user name or a fragment of SQL. Where the database cannot be
 * reached or entered, it says so and names the setting. Otherwise the error's
 * class and its code (the server's five-character SQLSTATE, or the system's)
 * say enough to act on.
 */
export function describeFailure(error: unknown): string {
  const kind = error instanceof Error ? error.name : "unknown error";
  const code = codeOf(error);
  const known = databaseProblem(code, error);
  if (known !== null) return known;
  // The retry policy wraps what outlasted it.
  if (error instanceof TransientError && error.cause !== undefined) {
    return databaseProblem(codeOf(error.cause), error.cause) ?? kind;
  }
  return code === null ? kind : `${kind} ${code}`;
}

/** The connection string from the environment, or null (after saying so) when it is not set. */
export function databaseUrl(context: CliContext): string | null {
  const url = context.env[ENV_DATABASE_URL];
  if (url === undefined || url.trim() === "") {
    context.stderr(`hail: ${ENV_DATABASE_URL} is not set\n`);
    return null;
  }
  return url;
}

/**
 * `hail migrate`: applies every migration that is not yet recorded, in
 * order, each in its own transaction. Safe to run again and safe to run from
 * several hosts at once; the migration runner serialises them.
 *
 * Exit codes: 0 when the schema is current afterwards, 1 otherwise.
 *
 * It refuses, changing nothing, when an applied migration's content differs
 * from the shipped file or the database records a migration this build does
 * not know.
 *
 * Invariant: prints migration file names and counts only. The connection
 * string is never printed, and a failure is reported without the driver's
 * message.
 */
export const migrateCommand: Command = {
  path: ["migrate"],
  summary: `Apply pending database migrations (reads ${ENV_DATABASE_URL})`,
  positionals: [],
  flags: [
    {
      name: "schema",
      kind: "value",
      placeholder: "<name>",
      help: "Postgres schema to migrate. Omitted: the role's default",
    },
  ],
  run: async (context, args) => {
    const connectionString = databaseUrl(context);
    if (connectionString === null) return EXIT_FAILURE;
    const schema = args.flags["schema"];
    let db;
    try {
      db = context.connectDb({
        connectionString,
        // One connection holds the run's lock while another applies each file.
        maxConnections: 2,
        ...(typeof schema === "string" ? { schema } : {}),
      });
    } catch {
      context.stderr("hail: --schema must be a lowercase identifier\n");
      return EXIT_FAILURE;
    }
    try {
      const result = await migrate(db, await context.readMigrations());
      for (const name of result.applied) context.stdout(`applied ${name}\n`);
      context.stdout(
        `migrations: ${String(result.applied.length)} applied, ` +
          `${String(result.skipped.length)} already in place\n`,
      );
      return EXIT_OK;
    } catch (error) {
      if (error instanceof MigrationRefusedError) {
        // File names only; safe to print.
        const advice =
          error.reason === "ahead"
            ? "it was migrated by a newer build; run that build, not this one"
            : "never edit an applied migration; restore the file and add a new one";
        context.stderr(`hail: migrate refused: ${error.message} (${advice})\n`);
        return EXIT_FAILURE;
      }
      context.stderr(`hail: migrate failed (${describeFailure(error)})\n`);
      return EXIT_FAILURE;
    } finally {
      await db.close().catch(() => undefined);
    }
  },
};
