import type { CloudflareDurableObjectState, CloudflareEnv } from "./runtime.js";
import { APP_MAX_BYTES, APP_ROUTES } from "../../src/web/appRoutes.js";
import { isPrivateKey } from "../../src/web/changeMessage.js";
import { SETTING_MAX_BYTES, SETTING_ROUTES } from "../../src/web/settingRoutes.js";
import type { KeepResult, KeptChange } from "../../src/web/settingRoutes.js";
import type { KeptRow } from "../../src/web/changeHistory.js";
import { createSite } from "../../src/web/site.js";
import type { SiteRequest, SiteSettings, Stored } from "../../src/web/site.js";
import { MAX_BYTES } from "../../src/web/wire.js";
import type { WaitingChange } from "../../src/web/changeAnswer.js";
import type { Envelope, SiteFacts } from "../../src/web/wire.js";
import { viewFor } from "../../src/web/receive.js";
import { STATUS_PAGE_CSP } from "../../src/web/statusPageStyle.js";
import {
  dueMail,
  mailFailed,
  mailSent,
  mailText,
  nextMailAt,
  reportArrived,
} from "../../src/web/silence.js";
import type { Silence } from "../../src/web/silence.js";

type Env = CloudflareEnv;
interface StoredWire {
  readonly raw: string;
  readonly readAt: string;
  readonly arrivedAt: string;
}

/** Hail follows no change that is older. */
const HOUR_MS = 60 * 60_000;
const MOST_WAITING = 50;
/** In an hour. */
const MOST_PER_ACCOUNT = 20;

const EMPTY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex",
  "content-security-policy": STATUS_PAGE_CSP,
  "strict-transport-security": "max-age=31536000",
};

const APP_HEADERS = ["authorization", "mcp-protocol-version", "mcp-method", "mcp-name"];
const appHeaders = (headers: Headers): Record<string, string> =>
  Object.fromEntries(
    APP_HEADERS.flatMap((name) => {
      const value = headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );

function settingsOf(env: Env): SiteSettings {
  const pushSecrets = [env.HAIL_WEBSITE_PUSH_SECRET, env.HAIL_WEBSITE_PUSH_SECRET_NEXT].filter(
    (value): value is string => value !== undefined && value.length >= 32,
  );
  return {
    ...(env.HAIL_WEBSITE_ORIGIN === undefined ? {} : { origin: env.HAIL_WEBSITE_ORIGIN }),
    pushSecrets,
    apps: env.HAIL_WEBSITE_APPS === "on",
    ...(env.HAIL_WEBSITE_APP_ADDRESSES === undefined
      ? {}
      : { appAddresses: env.HAIL_WEBSITE_APP_ADDRESSES }),
    ...(env.HAIL_WEBSITE_SESSION_SECRET === undefined
      ? {}
      : { sessionSecret: env.HAIL_WEBSITE_SESSION_SECRET }),
    ...(env.HAIL_WEBSITE_GITHUB_CLIENT_ID === undefined
      ? {}
      : { githubClientId: env.HAIL_WEBSITE_GITHUB_CLIENT_ID }),
    ...(env.HAIL_WEBSITE_GITHUB_CLIENT_SECRET === undefined
      ? {}
      : { githubClientSecret: env.HAIL_WEBSITE_GITHUB_CLIENT_SECRET }),
  };
}

async function readBounded(request: Request, most: number): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array();
  const reader = (request.body as unknown as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > most) {
      await reader.cancel();
      return null;
    }
    chunks.push(item.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function responseOf(
  result: {
    readonly status: number;
    readonly body: string | Uint8Array;
    readonly headers: Readonly<Record<string, string | readonly string[]>>;
  },
  head: boolean,
): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(result.headers)) {
    for (const item of typeof value === "string" ? [value] : value) headers.append(name, item);
  }
  return new Response(head || result.body.length === 0 ? null : result.body, {
    status: result.status,
    headers,
  });
}

/** Durable Object holds one latest report and one-use sign-in state. */
export class HailSiteStore {
  constructor(
    private readonly state: CloudflareDurableObjectState,
    private readonly env: Env,
  ) {
    this.state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS site_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, used_at INTEGER NOT NULL)",
    );
    this.state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS change (id TEXT PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL, raw TEXT NOT NULL, signature TEXT NOT NULL, before TEXT, state TEXT NOT NULL DEFAULT 'waiting', reason TEXT, settled_at INTEGER)",
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let body: Uint8Array | undefined;
    const report = request.method === "PUT" && url.pathname === "/snapshot";
    const { apps = false } = settingsOf(this.env);
    const { HAIL_WEBSITE_CHANGES: changes, HAIL_WEBSITE_CHANGE_KEY: key = "" } = this.env;
    const mayAsk = changes === "on" && isPrivateKey(key);
    const isPost = request.method === "POST";
    const most = report
      ? MAX_BYTES
      : isPost && apps && APP_ROUTES.has(url.pathname)
        ? APP_MAX_BYTES
        : isPost && mayAsk && SETTING_ROUTES.has(url.pathname)
          ? SETTING_MAX_BYTES
          : 0;
    if (most > 0) {
      const read = await readBounded(request, most);
      if (read === null) {
        if (report) console.log(JSON.stringify({ event: "site.report.refused", status: 413 }));
        return responseOf({ status: 413, body: "", headers: EMPTY_HEADERS }, false);
      }
      body = read;
    }
    const ports = {
      settings: settingsOf(this.env),
      now: () => new Date(),
      transact: async <T>(
        decide: (stored: Stored | null) => { readonly next?: Stored; readonly result: T },
      ): Promise<T> =>
        this.state.storage.transaction(async () => {
          const raw = await this.state.storage.get<StoredWire>("report");
          const stored =
            raw === undefined
              ? null
              : { raw: raw.raw, readAt: new Date(raw.readAt), arrivedAt: new Date(raw.arrivedAt) };
          const choice = decide(stored);
          if (choice.next !== undefined) {
            const { everySeconds } = JSON.parse(choice.next.raw) as Envelope;
            const previous = (await this.state.storage.get<Silence>("silence")) ?? null;
            const arrivedAt = choice.next.arrivedAt.getTime();
            await this.state.storage.put(
              "silence",
              reportArrived(previous, everySeconds, arrivedAt),
            );
            await this.state.storage.put("report", {
              raw: choice.next.raw,
              readAt: choice.next.readAt.toISOString(),
              arrivedAt: choice.next.arrivedAt.toISOString(),
            } satisfies StoredWire);
            await this.scheduleAlarm();
          }
          return choice.result;
        }),
      ...(mayAsk
        ? {
            changes: {
              key,
              keep: (change: KeptChange): Promise<KeepResult> =>
                this.state.storage.transaction(async () => {
                  const { sql } = this.state.storage;
                  const at = change.at.getTime();
                  const known = sql.exec("SELECT 1 FROM change WHERE id = ?", change.id).toArray();
                  if (known.length > 0) return "kept";
                  const [count] = sql
                    .exec(
                      `SELECT COALESCE(SUM(state = 'waiting'), 0) AS waiting,
                              COALESCE(SUM(account = ?), 0) AS own FROM change WHERE at > ?`,
                      ...[change.account, at - HOUR_MS],
                    )
                    .toArray() as readonly { readonly waiting: number; readonly own: number }[];
                  if ((count?.waiting ?? 0) >= MOST_WAITING) return "full";
                  if ((count?.own ?? 0) >= MOST_PER_ACCOUNT) return "too-many";
                  sql.exec(
                    `INSERT INTO change (id, account, at, raw, signature, before)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    ...[change.id, change.account, at],
                    ...[change.raw, change.signature, change.before],
                  );
                  await this.scheduleAlarm();
                  return "kept";
                }),
              history: (now: Date): Promise<readonly KeptRow[]> => {
                const rows = this.state.storage.sql
                  .exec(
                    `SELECT id, account, at, raw, before, state, reason, settled_at AS settledAt
                       FROM change WHERE at > ? ORDER BY at DESC, id LIMIT 100`,
                    now.getTime() - 30 * 24 * HOUR_MS,
                  )
                  .toArray() as readonly (Omit<KeptRow, "at" | "settledAt"> & {
                  readonly at: number;
                  readonly settledAt: number | null;
                })[];
                return Promise.resolve(
                  rows.map(({ at, settledAt, ...row }) => ({
                    ...{ ...row, at: new Date(at) },
                    settledAt: settledAt === null ? null : new Date(settledAt),
                  })),
                );
              },
              heard: (results: SiteFacts["results"]): Promise<void> =>
                this.state.storage.transaction(() => {
                  for (const { id, state, reason, at } of results)
                    this.state.storage.sql.exec(
                      // An end stays: no later report can take it back.
                      `UPDATE change SET state = ?, reason = ?, settled_at = ?
                        WHERE id = ? AND (state = 'waiting' OR (state = 'received' AND ? <> 'received'))`,
                      ...[state, reason, state === "received" ? null : at.getTime(), id, state],
                    );
                  return Promise.resolve();
                }),
              waiting: (now: Date): Promise<readonly WaitingChange[]> =>
                Promise.resolve(
                  this.state.storage.sql
                    .exec(
                      "SELECT id, raw, signature FROM change WHERE state = 'waiting' AND at > ? ORDER BY at, id LIMIT 20",
                      now.getTime() - HOUR_MS,
                    )
                    .toArray() as readonly WaitingChange[],
                ),
            },
          }
        : {}),
      useOnce: (key: string, untilMs: number) =>
        this.state.storage.transaction(async () => {
          const { sql } = this.state.storage;
          const [row] = sql
            .exec("SELECT used_at FROM site_state WHERE key = ?", key)
            .toArray() as readonly { readonly used_at: number }[];
          if (row !== undefined) return { first: false, usedAt: row.used_at };
          const usedAt = Date.now();
          sql.exec(
            "INSERT INTO site_state (key, value, used_at) VALUES (?, ?, ?)",
            ...[key, String(untilMs), usedAt],
          );
          await this.scheduleAlarm();
          return { first: true, usedAt };
        }),
      viewFor: (envelope: Envelope, accountId: string) =>
        Promise.resolve(viewFor(envelope, accountId)),
      fetch: async (
        target: string,
        init: {
          readonly method: string;
          readonly headers?: Readonly<Record<string, string>>;
          readonly body?: string;
        },
      ) => {
        const result = await globalThis.fetch(target, {
          ...init,
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        return { ok: result.ok, json: async () => await result.json() };
      },
      log: (event: string, fields?: Readonly<Record<string, string | number>>) =>
        console.log(JSON.stringify({ event, ...fields })),
    };
    const siteRequest: SiteRequest = {
      method: request.method,
      path: url.pathname,
      headers: {
        cookie: request.headers.get("cookie") ?? undefined,
        origin: request.headers.get("origin") ?? undefined,
        "content-type": request.headers.get("content-type") ?? undefined,
        ...appHeaders(request.headers),
        "x-hail-time": request.headers.get("x-hail-time") ?? undefined,
        "x-hail-signature": request.headers.get("x-hail-signature") ?? undefined,
        query: url.search.slice(1),
      },
      ...(body === undefined ? {} : { body }),
    };
    return responseOf(await createSite(ports)(siteRequest), request.method === "HEAD");
  }

  async alarm(): Promise<void> {
    try {
      await this.state.storage.transaction(async () => {
        const report = await this.state.storage.get<StoredWire>("report");
        if (
          report !== undefined &&
          Date.now() - new Date(report.arrivedAt).getTime() >= 24 * 60 * 60_000
        )
          await this.state.storage.delete("report");
        this.state.storage.sql.exec(
          "DELETE FROM change WHERE at <= ?",
          Date.now() - 30 * 24 * 60 * 60_000,
        );
        const keys = this.state.storage.sql.exec("SELECT key, value FROM site_state").toArray();
        for (const item of keys) {
          if (
            typeof item === "object" &&
            item !== null &&
            "key" in item &&
            typeof item.key === "string" &&
            "value" in item &&
            Number(item.value) <= Date.now()
          )
            this.state.storage.sql.exec("DELETE FROM site_state WHERE key = ?", item.key);
        }
      });
    } catch {
      console.log(JSON.stringify({ event: "site.cleanup.failed" }));
    }
    try {
      await this.sendDueMail();
    } catch {
      console.log(JSON.stringify({ event: "site.alert.failed", code: "unknown" }));
    }
    await this.scheduleAlarm();
  }

  /** The mail leaves outside a transaction. Dying right after it may send it once more. */
  private async sendDueMail(): Promise<void> {
    const send = mailerOf(this.env);
    const state = await this.state.storage.get<Silence>("silence");
    if (send === null || state === undefined) return;
    const mail = dueMail(state, Date.now());
    if (mail === null) return;
    let failure: string | null = null;
    try {
      await send(mailText(mail));
    } catch (error) {
      failure = mailCode(error);
    }
    await this.state.storage.transaction(async () => {
      const current = (await this.state.storage.get<Silence>("silence")) ?? state;
      const next = failure === null ? mailSent : mailFailed;
      await this.state.storage.put("silence", next(current, mail, Date.now()));
    });
    console.log(
      JSON.stringify(
        failure === null
          ? { event: "site.alert.sent", kind: mail.kind }
          : { event: "site.alert.failed", kind: mail.kind, code: failure },
      ),
    );
  }

  private async scheduleAlarm(): Promise<void> {
    const deadlines: number[] = [];
    const report = await this.state.storage.get<StoredWire>("report");
    if (report !== undefined)
      deadlines.push(new Date(report.arrivedAt).getTime() + 24 * 60 * 60_000);
    for (const item of this.state.storage.sql.exec("SELECT MIN(at) AS at FROM change").toArray()) {
      if (typeof item === "object" && item !== null && "at" in item && item.at !== null)
        deadlines.push(Number(item.at) + 30 * 24 * 60 * 60_000);
    }
    for (const item of this.state.storage.sql.exec("SELECT value FROM site_state").toArray()) {
      if (
        typeof item === "object" &&
        item !== null &&
        "value" in item &&
        Number.isFinite(Number(item.value))
      )
        deadlines.push(Number(item.value));
    }
    const silence = await this.state.storage.get<Silence>("silence");
    const mailAt = silence === undefined ? null : nextMailAt(silence);
    // Without a mail service nothing would ever settle a due mail.
    if (mailAt !== null && mailerOf(this.env) !== null) deadlines.push(mailAt);
    // What is overdue waits a minute, so that a part that keeps failing cannot spin.
    if (deadlines.length > 0)
      await this.state.storage.setAlarm(Math.max(Date.now() + 60_000, Math.min(...deadlines)));
  }
}

function mailerOf(
  env: Env,
): ((mail: { readonly subject: string; readonly text: string }) => Promise<unknown>) | null {
  const service = env.HAIL_ALERT_MAIL;
  const from = env.HAIL_WEBSITE_ALERT_FROM;
  const to = env.HAIL_WEBSITE_ALERT_TO;
  if (service === undefined || !from || !to) return null;
  return (mail) => service.send({ from, to, ...mail });
}

/** The code only: the message of the error can hold an address. */
function mailCode(error: unknown): string {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error) ||
    typeof error.code !== "string"
  )
    return "unknown";
  return /^E_[A-Z_]{1,60}$/u.test(error.code) ? error.code : "unknown";
}

// Cloudflare calls the required module default entry point.
// eslint-disable-next-line no-restricted-syntax -- Cloudflare Workers require a default fetch export.
export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const id = env.HAIL_SITE.idFromName("site");
    return env.HAIL_SITE.get(id).fetch(request);
  },
};
