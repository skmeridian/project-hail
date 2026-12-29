import type { CloudflareDurableObjectState, CloudflareEnv } from "./runtime.js";
import { createSite } from "../../src/web/site.js";
import type { SiteRequest, SiteSettings, Stored } from "../../src/web/site.js";
import { MAX_BYTES } from "../../src/web/wire.js";
import type { Envelope } from "../../src/web/wire.js";
import { viewFor } from "../../src/web/receive.js";
import { STATUS_PAGE_CSP } from "../../src/web/statusPageStyle.js";

type Env = CloudflareEnv;
interface StoredWire {
  readonly raw: string;
  readonly readAt: string;
  readonly arrivedAt: string;
}

const EMPTY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-robots-tag": "noindex",
  "content-security-policy": STATUS_PAGE_CSP,
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

function settingsOf(env: Env): SiteSettings {
  const pushSecrets = [env.HAIL_WEBSITE_PUSH_SECRET, env.HAIL_WEBSITE_PUSH_SECRET_NEXT].filter(
    (value): value is string => value !== undefined && value.length >= 32,
  );
  return {
    ...(env.HAIL_WEBSITE_ORIGIN === undefined ? {} : { origin: env.HAIL_WEBSITE_ORIGIN }),
    pushSecrets,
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

async function readBounded(request: Request): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array();
  const reader = (request.body as unknown as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > MAX_BYTES) {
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
      "CREATE TABLE IF NOT EXISTS site_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let body: Uint8Array | undefined;
    if (request.method === "PUT" && url.pathname === "/snapshot") {
      const read = await readBounded(request);
      if (read === null) {
        console.log(JSON.stringify({ event: "site.report.refused", status: 413 }));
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
            await this.state.storage.put("report", {
              raw: choice.next.raw,
              readAt: choice.next.readAt.toISOString(),
              arrivedAt: choice.next.arrivedAt.toISOString(),
            } satisfies StoredWire);
            await this.scheduleAlarm();
          }
          return choice.result;
        }),
      consumeSignin: async (state: string, expiresAt: number): Promise<boolean> =>
        this.state.storage.transaction(async () => {
          const key = `signin:${state}`;
          const rows = this.state.storage.sql
            .exec("SELECT key FROM site_state WHERE key = ?", key)
            .toArray();
          if (rows.length > 0) return false;
          this.state.storage.sql.exec(
            "INSERT INTO site_state (key, value) VALUES (?, ?)",
            key,
            String(expiresAt),
          );
          await this.scheduleAlarm();
          return true;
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
        "x-hail-time": request.headers.get("x-hail-time") ?? undefined,
        "x-hail-signature": request.headers.get("x-hail-signature") ?? undefined,
        query: url.search.slice(1),
      },
      ...(body === undefined ? {} : { body }),
    };
    return responseOf(await createSite(ports)(siteRequest), request.method === "HEAD");
  }

  async alarm(): Promise<void> {
    await this.state.storage.transaction(async () => {
      const report = await this.state.storage.get<StoredWire>("report");
      if (
        report !== undefined &&
        Date.now() - new Date(report.arrivedAt).getTime() >= 24 * 60 * 60_000
      )
        await this.state.storage.delete("report");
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
      await this.scheduleAlarm();
    });
  }

  private async scheduleAlarm(): Promise<void> {
    const deadlines: number[] = [];
    const report = await this.state.storage.get<StoredWire>("report");
    if (report !== undefined)
      deadlines.push(new Date(report.arrivedAt).getTime() + 24 * 60 * 60_000);
    for (const item of this.state.storage.sql.exec("SELECT value FROM site_state").toArray()) {
      if (
        typeof item === "object" &&
        item !== null &&
        "value" in item &&
        Number.isFinite(Number(item.value))
      )
        deadlines.push(Number(item.value));
    }
    if (deadlines.length > 0) await this.state.storage.setAlarm(Math.min(...deadlines));
  }
}

// Cloudflare calls the required module default entry point.
// eslint-disable-next-line no-restricted-syntax -- Cloudflare Workers require a default fetch export.
export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const id = env.HAIL_SITE.idFromName("site");
    return env.HAIL_SITE.get(id).fetch(request);
  },
};
