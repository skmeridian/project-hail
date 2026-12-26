import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import { createLogger } from "../../core/log.js";
import { PgForgePauses } from "../../core/forgePauses.js";
import type { Logger } from "../../core/types.js";
import { SharedPauses } from "../../forge/sharedPauses.js";
import type { ForgeRegistry } from "../../forge/types.js";
import type { SecretValueRegistry } from "../../secrets/index.js";
import { fixedConfig } from "./configNow.js";
import type { ConfigNow } from "./configNow.js";
import { NONE_ENDING } from "./endingRepos.js";
import type { EndingRepos } from "./endingRepos.js";
import { composeForges } from "./forges.js";
import type { ForgeDeps } from "./forges.js";
import { JobModes } from "./jobModes.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { composeSecrets } from "./secrets.js";
import type { ComposedSecrets } from "./secrets.js";
import { assertSchemaCurrent, servedRepos } from "./startChecks.js";

/** Environment variable holding the Postgres connection string. Its value is a credential and is never printed. */
export const ENV_DATABASE_URL = "HAIL_DATABASE_URL";

/** What every composed process stands on. */
export interface ProcessBase {
  readonly log: Logger;
  /** The guarded code host of every forge a served repository lives on. */
  readonly forges: ForgeRegistry;
  /** Where the guard of `forges` gets the write mode of a repository. */
  readonly modes: JobModes;
  /** What `readEnding` found; nothing without it. */
  readonly ending: EndingRepos;
  /** What the code hosts were built from, for a check before the first claim. */
  readonly forgeDeps: ForgeDeps;
  /** Checked: its schema is exactly the one this build ships. The caller closes it. */
  readonly db: Db;
  /** Registers one more value for redaction. */
  readonly protect: (value: string) => void;
  /** Finds registered values in a text. */
  readonly secrets: Pick<SecretValueRegistry, "spans" | "scrub">;
  /** Reads the credential a setting refers to; see {@link ComposedSecrets.read}. */
  readonly readSecret: ComposedSecrets["read"];
}

/** The slugs this instance serves. @throws {ComposeError} when there is none. */
export function requireServed(config: HailConfig): string[] {
  const served = servedRepos(config);
  if (served.length === 0) {
    throw new ComposeError(
      "this instance serves no repository (see routing.owned_repos and repos.*.mode)",
    );
  }
  return served;
}

/** Secrets and a logger that never shows one. Nothing is connected yet. */
export interface LoggingBase {
  readonly log: Logger;
  readonly secrets: ComposedSecrets;
  /** Opens the database and checks its schema. The caller closes it. */
  openDb(): Promise<Db>;
}

/**
 * Builds what every composed process starts from. It holds no code-host
 * credential: `hail serve` stands on this alone.
 *
 * @throws {ComposeError} when the database URL is not set.
 */
export function composeLogging(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
): LoggingBase {
  const { clock } = runtime;
  const url = runtime.env[ENV_DATABASE_URL];
  if (url === undefined || url.trim() === "") {
    throw new ComposeError(`${ENV_DATABASE_URL} is not set`);
  }
  const secrets = composeSecrets(config, {
    env: runtime.env,
    files: runtime.files,
    now: () => clock.now(),
  });
  secrets.protect(url);
  const instanceId = config.routing.instance_id;
  const log = createLogger({
    clock,
    sinks: [{ write: (line) => runtime.logLine(secrets.registry.scrub(line)) }],
    ...(instanceId === undefined ? {} : { base: { instance_id: instanceId } }),
  });
  return {
    log,
    secrets,
    openDb: async () => {
      const db = runtime.connectDb({
        connectionString: url,
        ...(options.schema === undefined ? {} : { schema: options.schema }),
        onIdleError: (err) => {
          log.event("db.idle-error", { error: err.name });
        },
      });
      await assertSchemaCurrent(db, runtime);
      return db;
    },
  };
}

/**
 * The logger and the schema-checked database, for a command that never calls
 * a code host and so needs none of its credentials. The caller closes the database.
 *
 * @throws {ComposeError} with a message that names settings and never a value.
 */
export async function composeStore(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
): Promise<Pick<ProcessBase, "log" | "db">> {
  const logging = composeLogging(config, runtime, options);
  return { log: logging.log, db: await logging.openDb() };
}

/**
 * Builds what the worker and the scheduled commands share: secrets, the
 * logger, the guarded code hosts and a database whose schema was checked.
 * With `follow`, the write mode follows the configuration file downwards.
 * With `readEnding`, the code hosts of the repositories it finds are built too.
 *
 * Invariants:
 * - The database URL and every declared secret are registered for redaction
 *   before the first log line that could carry one is written.
 * - It refuses rather than degrade, and leaves no connection open when it does.
 *
 * @throws {ComposeError} with a message that names settings and never a value.
 */
export async function composeBase(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
  follow: (log: Logger) => ConfigNow = () => fixedConfig(config),
  readEnding: (db: Db) => Promise<EndingRepos> = () => Promise.resolve(NONE_ENDING),
): Promise<ProcessBase> {
  const logging = composeLogging(config, runtime, options);
  const { log, secrets } = logging;
  const pauses = new SharedPauses({ clock: runtime.clock, log });
  const forgeDeps = { secrets, log, pauses, fetch: runtime.fetch, clock: runtime.clock };
  const db = await logging.openDb();
  pauses.use(new PgForgePauses(db));
  const compose = async () => {
    const ending = await readEnding(db);
    const modes = new JobModes(config, follow(log), log, ending);
    const wanted = ending.repos.map(({ forgeId }) => forgeId);
    return { ending, modes, forges: await composeForges(config, forgeDeps, modes.of, wanted) };
  };
  const composed = await compose().catch(async (error: unknown) => {
    await db.close().catch(() => undefined);
    throw error;
  });
  return {
    ...{ log, forgeDeps, db, ...composed },
    secrets: secrets.registry,
    readSecret: (setting) => secrets.read(setting),
    protect: (value) => {
      secrets.protect(value);
    },
  };
}
