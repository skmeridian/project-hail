import type { HailConfig } from "../../config/types.js";
import { viewFor } from "../../web/receive.js";
import { createSite } from "../../web/site.js";
import type { UseOnce } from "../../web/appSignin.js";
import type { SitePorts, SiteRequest, SiteResponse } from "../../web/site.js";
import { fitEnvelope, parseEnvelope } from "../../web/wire.js";
import type { Envelope } from "../../web/wire.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { readStatusViews } from "./statusEnvelope.js";
import { readSiteFacts } from "./siteFacts.js";
import { isPrivateKey } from "../../web/changeMessage.js";
import type { KeptRow } from "../../web/changeHistory.js";
import type { Db } from "../../core/db.js";

interface AskedRow {
  readonly id: string;
  readonly raw: string;
  readonly before: string | null;
  readonly state: KeptRow["state"];
  readonly reason: string | null;
  readonly received_at: Date | string;
  readonly settled_at: Date | string | null;
}

const CHANGE_KEY = "HAIL_WEBSITE_CHANGE_KEY";
/** Whether people may change settings and the order at the site on this computer. */
export const takesChanges = (config: HailConfig, env: HostRuntime["env"]): boolean =>
  config.website?.changes?.enabled === true && env["HAIL_WEBSITE_CHANGES"]?.trim() === "on";

const READ_URL = "HAIL_READ_DATABASE_URL";
const SESSION_SECRET = "HAIL_WEBSITE_SESSION_SECRET";
const CLIENT_ID = "HAIL_WEBSITE_GITHUB_CLIENT_ID";
const CLIENT_SECRET = "HAIL_WEBSITE_GITHUB_CLIENT_SECRET";
const MIN_SECRET = 32;

/** One read of the database serves everybody for this long, so that visitors cannot load it. */
const SHARED_MS = 10_000;
/** Sign-ins that are remembered at once. Beyond it a new one is refused until an old one runs out. */
const MAX_SIGNINS = 10_000;

/**
 * Answers of `read`, shared by all who ask at the same time or shortly after.
 * A failure is not kept. `forget` makes the next one ask again.
 */
export function sharedRead<T>(
  read: () => Promise<T>,
  now: () => Date,
): { readonly read: () => Promise<T>; readonly forget: () => void } {
  let last: { readonly at: number; readonly value: Promise<T> } | null = null;
  return {
    read: () => {
      const at = now().getTime();
      if (last !== null && at - last.at < SHARED_MS) return last.value;
      const mine = { at, value: read() };
      last = mine;
      mine.value.catch(() => {
        if (last === mine) last = null;
      });
      return mine.value;
    },
    forget: () => {
      last = null;
    },
  };
}

/** The account stands in the signed text itself. */
function accountIn(raw: string): string {
  try {
    const { account } = JSON.parse(raw) as { readonly account?: unknown };
    return typeof account === "string" ? account : "";
  } catch {
    return "";
  }
}

/**
 * What people ask for here goes to Hail through the database. `kept` is told
 * after each one, so that the next page shows it.
 */
function changesHere(
  withDb: <T>(work: (db: Db) => Promise<T>) => Promise<T>,
  key: string,
  kept: () => void,
): NonNullable<SitePorts["changes"]> {
  return {
    key,
    keep: ({ id, raw, signature, before }) =>
      withDb(async (db) => {
        const { rows } = await db.query<{ readonly result: string }>(
          "SELECT hail_site.keep_here($1::uuid, $2, $3, $4) AS result",
          [id, raw, signature, before],
        );
        const result = rows[0]?.result;
        if (result === "full" || result === "too-many") return result;
        if (result !== "kept") throw new Error("the change was not stored");
        kept();
        return result;
      }),
    history: () =>
      withDb(async (db) => {
        const { rows } = await db.query<AskedRow>(
          `SELECT id, raw, before, state, reason, received_at, settled_at
             FROM hail_site.asked_here ORDER BY received_at DESC, id LIMIT 100`,
        );
        return rows.map((row) => ({
          ...{ id: row.id, raw: row.raw, before: row.before, account: accountIn(row.raw) },
          ...{ state: row.state, reason: row.reason, at: new Date(row.received_at) },
          settledAt: row.settled_at === null ? null : new Date(row.settled_at),
        }));
      }),
  };
}

/** Lets each sign-in end once. Kept in memory: after a restart the code host still takes its code only once. */
export function onceOnly(now: () => Date): UseOnce {
  const used = new Map<string, { readonly until: number; readonly at: number }>();
  return (id, until) => {
    const at = now().getTime();
    for (const [key, note] of used) if (note.until <= at) used.delete(key);
    const before = used.get(id);
    if (before !== undefined || used.size >= MAX_SIGNINS)
      return Promise.resolve({ first: false, usedAt: before?.at ?? 0 });
    used.set(id, { until, at });
    return Promise.resolve({ first: true, usedAt: at });
  };
}

/**
 * The status site with the database of this computer behind it. The same
 * handler as at Cloudflare, so sign-in and views cannot differ between them.
 *
 * @throws {ComposeError} naming the settings that are missing.
 */
export function composeLocalSite(
  config: HailConfig,
  rawConfig: unknown,
  runtime: HostRuntime,
  log: (event: string, fields?: Readonly<Record<string, string | number>>) => void,
): (request: SiteRequest) => Promise<SiteResponse> {
  const local = config.website?.local;
  if (local === undefined) throw new ComposeError("website.local is not configured");
  const setting = (name: string): string => runtime.env[name]?.trim() ?? "";
  const connectionString = setting(READ_URL);
  const sessionSecret = setting(SESSION_SECRET);
  const changesOn = takesChanges(config, runtime.env);
  const changeKey = setting(CHANGE_KEY);
  const absent = [READ_URL, SESSION_SECRET, CLIENT_ID, CLIENT_SECRET].filter(
    (name) => setting(name) === "",
  );
  if (absent.length > 0) throw new ComposeError(`these settings are missing: ${absent.join(", ")}`);
  if (sessionSecret.length < MIN_SECRET)
    throw new ComposeError(`${SESSION_SECRET} needs at least ${String(MIN_SECRET)} characters`);
  if (changesOn && !isPrivateKey(changeKey))
    throw new ComposeError(
      `${CHANGE_KEY} has to be the private line of the key while HAIL_WEBSITE_CHANGES is on`,
    );

  const now = (): Date => runtime.clock.now();
  const withDb = async <T>(work: (db: Db) => Promise<T>): Promise<T> => {
    const db = runtime.connectDb({
      ...{ connectionString, maxConnections: 1, schema: "hail_read", connectTimeoutMs: 10_000 },
    });
    try {
      return await work(db);
    } finally {
      await db.close().catch(() => undefined);
    }
  };
  const said = new Set<string>();
  /** The settings for the pages that change them. Without them the site still shows the status. */
  const settingsOf = async (db: Db): Promise<Pick<Envelope, "changes">> => {
    if (!changesOn) return {};
    let why: string;
    try {
      const { facts, wrong } = await readSiteFacts(db, rawConfig, config, local.readers, now());
      if (wrong === null) return { changes: facts };
      why = wrong;
    } catch {
      why = "the login has to be in hail_publisher, and reader.sql has to have run";
    }
    if (!said.has(why)) log("site.settings.unread", { why });
    said.add(why);
    return {};
  };
  const status = sharedRead(
    () =>
      withDb(async (db): Promise<Envelope> => {
        const { envelopeWith } = await readStatusViews(db, config, local.readers, SHARED_MS / 1000);
        const settings = await settingsOf(db);
        // The way over the wire as well: what the page may not show has to fail here too.
        const parsed = parseEnvelope(
          fitEnvelope((most, runMost) => ({ ...envelopeWith(most, runMost), ...settings })),
        );
        if (!parsed.ok) throw new Error("the status does not fit its format");
        return parsed.envelope;
      }),
    now,
  );
  return createSite({
    settings: {
      ...{ origin: local.origin, local: true, sessionSecret },
      ...{ githubClientId: setting(CLIENT_ID), githubClientSecret: setting(CLIENT_SECRET) },
    },
    ...{ now, log, read: status.read, useOnce: onceOnly(now) },
    ...(changesOn ? { changes: changesHere(withDb, changeKey, status.forget) } : {}),
    viewFor: (envelope, accountId) => Promise.resolve(viewFor(envelope, accountId)),
    fetch: async (url, init) => {
      const answer = await runtime.fetch(url, {
        ...{ method: init.method, headers: { ...init.headers }, redirect: "manual" },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(20_000),
      });
      return {
        ok: answer.status >= 200 && answer.status < 300,
        json: async () => JSON.parse(await answer.text()) as unknown,
      };
    },
  });
}
