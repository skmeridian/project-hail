/**
 * The last thing between the live check and the network. It judges the
 * request itself, whatever code above it built it, so a mistake in the tool,
 * the adapter or the write guard cannot reach another repository.
 */
import type { FetchFn } from "../../src/forge/transport.js";
import { DEFAULT_API_URL } from "../../src/forge/github/index.js";
import { at, isRecord } from "../../src/forge/github/json.js";
import { isListedMutation, isListedWrite } from "./writeRules.js";

/** A `fetch` that lets only the requests of one repository out. */
export interface FetchGate {
  readonly fetch: FetchFn;
  /** Tells the gate the id of the repository: the code host's links to further pages use it. */
  pin(id: number): void;
  /** Lets the listed writes out from now on. Called once the safety rules passed, never before. */
  openWrites(): void;
  /** Whether writes are let out. */
  writing(): boolean;
  /** What was refused: the method and the reason, never an address or a body. */
  readonly refused: readonly string[];
}

/** Thrown instead of sending. */
export class GateRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateRefusedError";
  }
}

const parsed = (body: string | undefined): unknown => {
  try {
    return JSON.parse(body ?? "") as unknown;
  } catch {
    return undefined;
  }
};

/** Why a GraphQL request may not go out, or null: a query about this repository may, a listed mutation with `writes`. */
function graphqlRefusal(body: unknown, slug: string, writes: boolean): string | null {
  const query = at(body, "query");
  if (writes && typeof query === "string" && isListedMutation(query, at(body, "variables"))) {
    return null;
  }
  if (typeof query !== "string" || !/^\s*query\b/u.test(query)) return "GraphQL that is no query";
  if (/\b(?:mutation|subscription)\b/u.test(query)) return "GraphQL that is no query";
  const variables = at(body, "variables");
  if (!isRecord(variables)) return null;
  const { owner, name } = variables;
  if (owner === undefined && name === undefined) return null;
  const named = `${String(owner)}/${String(name)}`.toLowerCase();
  return named === slug ? null : "GraphQL about another repository";
}

/** Whether a token is asked for this repository alone. */
function tokenRefusal(body: unknown, slug: string): string | null {
  const repositories = at(body, "repositories");
  const name = slug.split("/")[1];
  const alone =
    Array.isArray(repositories) &&
    repositories.length === 1 &&
    String(repositories[0]).toLowerCase() === name;
  return alone ? null : "a token that is not for this repository alone";
}

/**
 * Builds the gate for one repository.
 *
 * Invariants:
 * - Only the address of the public API is contacted, and redirects are not
 *   followed: a renamed repository answers with one.
 * - Until `openWrites` is called nothing is written: a `POST` goes out only for a GraphQL
 *   query, and for the App's own token, which must be asked for this
 *   repository alone. With it, only what `writeRules.ts` lists goes out too.
 * - A path that names a repository names this one.
 */
export function createFetchGate(fetch: FetchFn, repository: string): FetchGate {
  const slug = repository.toLowerCase();
  const refused: string[] = [];
  let writes = false;
  let pinned: string | null = null;

  function refusal(url: URL, method: string, body: string | undefined): string | null {
    if (url.origin !== new URL(DEFAULT_API_URL).origin) return "another host";
    const path = url.pathname.toLowerCase();
    // `URL` resolves a plain `..`. One behind an encoded slash is still there, and a server may resolve it.
    if (/(?:\/|%2f)(?:\.|%2e){2}(?:\/|%2f|$)/u.test(path)) return "a path that leads elsewhere";
    if (method === "POST" && path === "/graphql") return graphqlRefusal(parsed(body), slug, writes);
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/u.test(path)) {
      return tokenRefusal(parsed(body), slug);
    }
    const base = `/repos/${slug}`;
    if (method !== "GET") {
      if (!writes) return "a write";
      const below = path.startsWith(`${base}/`) ? url.pathname.slice(base.length) : "";
      return isListedWrite(method, below, parsed(body)) ? null : "a write that is not on the list";
    }
    const inside = (prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);
    if (path === "/rate_limit" || inside(base)) return null;
    if (pinned !== null && inside(`/repositories/${pinned}`)) return null;
    return "a path outside this repository";
  }

  return {
    refused,
    openWrites() {
      writes = true;
    },
    writing: () => writes,
    pin(id) {
      pinned = String(id);
    },
    fetch: async (address, init) => {
      const why = refusal(new URL(address), init.method, init.body);
      if (why !== null) {
        refused.push(`${init.method}: ${why}`);
        throw new GateRefusedError(`the live check refused a request: ${why}`);
      }
      return fetch(address, { ...init, redirect: "manual" });
    },
  };
}
