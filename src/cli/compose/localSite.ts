import type { HailConfig } from "../../config/types.js";
import { viewFor } from "../../web/receive.js";
import { createSite } from "../../web/site.js";
import type { UseOnce } from "../../web/appSignin.js";
import type { SiteRequest, SiteResponse } from "../../web/site.js";
import { fitEnvelope, parseEnvelope } from "../../web/wire.js";
import type { Envelope } from "../../web/wire.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { readStatusViews } from "./statusEnvelope.js";

const READ_URL = "HAIL_READ_DATABASE_URL";
const SESSION_SECRET = "HAIL_WEBSITE_SESSION_SECRET";
const CLIENT_ID = "HAIL_WEBSITE_GITHUB_CLIENT_ID";
const CLIENT_SECRET = "HAIL_WEBSITE_GITHUB_CLIENT_SECRET";
const MIN_SECRET = 32;

/** One read of the database serves everybody for this long, so that visitors cannot load it. */
const SHARED_MS = 10_000;
/** Sign-ins that are remembered at once. Beyond it a new one is refused until an old one runs out. */
const MAX_SIGNINS = 10_000;

/** Answers of `read`, shared by all who ask at the same time or shortly after. A failure is not kept. */
export function sharedRead<T>(read: () => Promise<T>, now: () => Date): () => Promise<T> {
  let last: { readonly at: number; readonly value: Promise<T> } | null = null;
  return () => {
    const at = now().getTime();
    if (last !== null && at - last.at < SHARED_MS) return last.value;
    const mine = { at, value: read() };
    last = mine;
    mine.value.catch(() => {
      if (last === mine) last = null;
    });
    return mine.value;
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
  runtime: HostRuntime,
  log: (event: string, fields?: Readonly<Record<string, string | number>>) => void,
): (request: SiteRequest) => Promise<SiteResponse> {
  const local = config.website?.local;
  if (local === undefined) throw new ComposeError("website.local is not configured");
  const setting = (name: string): string => runtime.env[name]?.trim() ?? "";
  const connectionString = setting(READ_URL);
  const sessionSecret = setting(SESSION_SECRET);
  const absent = [READ_URL, SESSION_SECRET, CLIENT_ID, CLIENT_SECRET].filter(
    (name) => setting(name) === "",
  );
  if (absent.length > 0) throw new ComposeError(`these settings are missing: ${absent.join(", ")}`);
  if (sessionSecret.length < MIN_SECRET)
    throw new ComposeError(`${SESSION_SECRET} needs at least ${String(MIN_SECRET)} characters`);

  const now = (): Date => runtime.clock.now();
  const read = async (): Promise<Envelope> => {
    const db = runtime.connectDb({
      ...{ connectionString, maxConnections: 1, schema: "hail_read", connectTimeoutMs: 10_000 },
    });
    try {
      const { envelopeWith } = await readStatusViews(db, config, local.readers, SHARED_MS / 1000);
      // The way over the wire as well: what the page may not show has to fail here too.
      const parsed = parseEnvelope(fitEnvelope(envelopeWith));
      if (!parsed.ok) throw new Error("the status does not fit its format");
      return parsed.envelope;
    } finally {
      await db.close().catch(() => undefined);
    }
  };
  return createSite({
    settings: {
      ...{ origin: local.origin, local: true, sessionSecret },
      ...{ githubClientId: setting(CLIENT_ID), githubClientSecret: setting(CLIENT_SECRET) },
    },
    ...{ now, log, read: sharedRead(read, now), useOnce: onceOnly(now) },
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
