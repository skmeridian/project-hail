import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import { createLogger } from "../../core/log.js";
import type { Logger } from "../../core/types.js";
import type { ForgeRegistry } from "../../forge/types.js";
import type { SecretValueRegistry } from "../../secrets/index.js";
import { composeForges } from "./forges.js";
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
  /** Checked: its schema is exactly the one this build ships. The caller closes it. */
  readonly db: Db;
  /** Registers one more value for redaction. */
  readonly protect: (value: string) => void;
  /** Finds registered values in a text. */
  readonly secrets: Pick<SecretValueRegistry, "spans">;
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

/** Secrets and the logger that redacts them, before anything is connected. */
interface LogBase {
  readonly url: string;
  readonly secrets: ComposedSecrets;
  readonly log: Logger;
}

/** The database URL and every declared secret are registered for redaction before the first log line. */
function openLog(config: HailConfig, runtime: HostRuntime): LogBase {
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
  return { url, secrets, log };
}

/** Opens the database and checks its schema. Leaves no connection open when it refuses. */
async function openDatabase(
  { url, log }: LogBase,
  runtime: HostRuntime,
  options: { readonly schema?: string },
): Promise<Db> {
  const db = runtime.connectDb({
    connectionString: url,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
    onIdleError: (err) => {
      log.event("db.idle-error", { error: err.name });
    },
  });
  await assertSchemaCurrent(db, runtime);
  return db;
}

/**
 * Builds the logger and the schema-checked database, for a command that
 * never calls a code host and so needs none of its credentials.
 *
 * @throws {ComposeError} with a message that names settings and never a value.
 */
export async function composeStore(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
): Promise<Pick<ProcessBase, "log" | "db">> {
  const base = openLog(config, runtime);
  return { log: base.log, db: await openDatabase(base, runtime, options) };
}

/**
 * Builds what the worker and the scheduled commands share: secrets, the
 * logger, the guarded code hosts and a database whose schema was checked.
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
): Promise<ProcessBase> {
  const base = openLog(config, runtime);
  const { secrets, log } = base;
  const { fetch, clock } = runtime;
  const forges = await composeForges(config, { secrets, fetch, clock, log });
  const db = await openDatabase(base, runtime, options);
  return {
    ...{ log, forges, db },
    secrets: secrets.registry,
    protect: (value) => {
      secrets.protect(value);
    },
  };
}
