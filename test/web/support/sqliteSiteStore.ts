import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { HailSiteStore } from "../../../deploy/cloudflare/worker.js";
import type { CloudflareEnv } from "../../../deploy/cloudflare/runtime.js";

const ORIGIN = "https://status.example.invalid";
const databases = new WeakMap<HailSiteStore, DatabaseSync>();

/** Durable Object storage backed by a real in-memory SQLite database. */
export function storeWith(env: Partial<CloudflareEnv> = {}): HailSiteStore {
  const db = new DatabaseSync(":memory:");
  const values = new Map<string, unknown>();
  const storage = {
    get: <T>(key: string) => Promise.resolve(values.get(key) as T | undefined),
    put: (key: string, value: unknown) => Promise.resolve(void values.set(key, value)),
    delete: (key: string) => Promise.resolve(values.delete(key)),
    transaction: <T>(work: () => Promise<T>) => work(),
    setAlarm: () => Promise.resolve(),
    sql: {
      exec: (query: string, ...bindings: unknown[]) => {
        const rows = db.prepare(query).all(...(bindings as SQLInputValue[]));
        return { toArray: () => rows };
      },
    },
  };
  const store = new HailSiteStore({ storage }, {
    ...{ HAIL_WEBSITE_ORIGIN: ORIGIN, HAIL_WEBSITE_GITHUB_CLIENT_ID: "invented-client" },
    HAIL_WEBSITE_PUSH_SECRET: "an invented push secret for local tests only",
    ...{ HAIL_WEBSITE_GITHUB_CLIENT_SECRET: "invented-value" },
    HAIL_WEBSITE_SESSION_SECRET: "an invented session secret for local tests only",
    ...env,
  } as CloudflareEnv);
  databases.set(store, db);
  return store;
}

export function insertChange(
  store: HailSiteStore,
  change: {
    readonly id: string;
    readonly account: string;
    readonly at: number;
    readonly raw: string;
    readonly signature: string;
  },
): void {
  const db = databases.get(store);
  if (db === undefined) throw new TypeError("Unknown test site store");
  db.prepare(
    "INSERT INTO change (id, account, at, raw, signature, before) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    change.id,
    change.account,
    change.at,
    change.raw,
    change.signature,
    JSON.stringify({ schema: 1 }),
  );
}

export function changeCount(store: HailSiteStore): number {
  const db = databases.get(store);
  if (db === undefined) throw new TypeError("Unknown test site store");
  return Number(db.prepare("SELECT count(*) AS count FROM change").get()?.["count"] ?? 0);
}

export function storedChangeState(store: HailSiteStore, id: string): string | null {
  const db = databases.get(store);
  if (db === undefined) throw new TypeError("Unknown test site store");
  const row = db.prepare("SELECT state FROM change WHERE id = ?").get(id);
  return typeof row?.["state"] === "string" ? row["state"] : null;
}
