import { pauseEnd, resetOnOwnClock } from "../rateBudget.js";
import { HostError, RateLimited } from "../types.js";
import type { ForgeIdentity, HttpMethod, HttpResponse, HttpTransport, RepoRef } from "../types.js";
import { isRecord, reqArray, reqRecord } from "./json.js";
import type { JsonRecord } from "./json.js";

/**
 * The one place the adapter talks HTTP. Everything above it works with paths,
 * query parameters and GraphQL documents; this file adds the headers GitHub
 * asks for, follows pagination to the end, and turns a GraphQL error list
 * into the same typed `HostError` a REST status produces.
 *
 * Invariants:
 * - A list is complete or the call throws `truncated`; a partial list is
 *   never returned.
 * - A GraphQL response with an `errors` member is an error even when it also
 *   carries data: partial data is never returned.
 * - A pagination link is followed only when it points at the configured API
 *   origin, so a credential is never sent anywhere else.
 */

/** The REST API version the adapter was verified against. */
export const DEFAULT_API_VERSION = "2026-03-10";
/** Public GitHub. A self-hosted instance uses `https://<host>/api/v3`. */
export const DEFAULT_API_URL = "https://api.github.com";

const JSON_ACCEPT = "application/vnd.github+json";
const PAGE_SIZE = 100;

/** Configuration of {@link GitHubApi}. */
export interface GitHubApiOptions {
  readonly transport: HttpTransport;
  /**
   * A transport whose credentials can only read. When given, every GET and
   * every GraphQL query goes through it, so a read never carries a token that
   * could write. Mutations and other methods use `transport`.
   */
  readonly readTransport?: HttpTransport;
  /** REST base URL without a trailing slash. */
  readonly apiUrl?: string;
  /** GraphQL endpoint. Defaults to `<apiUrl>/graphql`; a self-hosted instance uses `https://<host>/api/graphql`. */
  readonly graphqlUrl?: string;
  /** Value of the `X-GitHub-Api-Version` header. */
  readonly apiVersion?: string;
  /** Upper bound on pages per list (100 items each). Reaching it throws `truncated`. */
  readonly maxPages?: number;
  /** Clock, for the reset time of a rate limit GitHub reported without one. */
  readonly now?: () => Date;
}

/** One REST call. `path` starts with `/` and is relative to the API base. */
export interface RestCall {
  readonly method: HttpMethod;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  /** The repository the call concerns; selects the installation credential. */
  readonly repo?: RepoRef;
  readonly identity?: ForgeIdentity;
  /** Media type, when not the default JSON one. */
  readonly accept?: string;
  readonly signal?: AbortSignal;
  /** Keep only the end of the body. See `HttpRequest.tailBytes`. */
  readonly tailBytes?: number;
  /** See {@link CallContext.asWriter}. */
  readonly asWriter?: boolean;
}

/** Who a GraphQL call runs as and for which repository. */
export interface CallContext {
  readonly repo?: RepoRef;
  readonly identity?: ForgeIdentity;
  /** See `HttpRequest.pastWritePause`. */
  readonly pastWritePause?: true;
  /**
   * Reads with the credential that writes, not with the one for reading. Only
   * for a question about that credential itself.
   */
  readonly asWriter?: boolean;
  /** A node of the query's `nodes` list that no longer exists is null in the answer, and no error. */
  readonly allowMissingCommentNodes?: boolean;
}

/** A GraphQL connection page as the adapter always requests it. */
interface Connection {
  readonly nodes: readonly unknown[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | undefined;
}

/**
 * Splits `owner/name` and returns the REST path prefix `/repos/<owner>/<name>`.
 * A GitHub slug has exactly two segments; anything else is refused before a
 * request is built from it.
 */
export function repoPath(repo: RepoRef): string {
  const { owner, name } = ownerAndName(repo);
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** The two halves of a GitHub repository slug. Throws `validation` for any other shape. */
export function ownerAndName(repo: RepoRef): { owner: string; name: string } {
  const parts = repo.slug.split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || owner === undefined || name === undefined || !owner || !name) {
    throw new HostError("validation", "a GitHub repository slug has the form owner/name");
  }
  return { owner, name };
}

/** Encodes a ref or branch name for a URL path, keeping `/` between segments. */
export function encodeRefPath(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

function nextLink(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(",")) {
    const match = /^\s*<([^>]+)>\s*;(.*)$/u.exec(part);
    if (match?.[1] !== undefined && /(?:^|;)\s*rel="?next"?\s*(?:;|$)/u.test(match[2] ?? "")) {
      return match[1];
    }
  }
  return undefined;
}

/** The typed GitHub client used by every service of the adapter. */
export class GitHubApi {
  readonly apiUrl: string;
  readonly graphqlUrl: string;
  private readonly transport: HttpTransport;
  private readonly readTransport: HttpTransport;
  private readonly apiVersion: string;
  private readonly maxPages: number;
  private readonly now: () => Date;

  constructor(options: GitHubApiOptions) {
    this.transport = options.transport;
    this.readTransport = options.readTransport ?? options.transport;
    this.apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/u, "");
    this.graphqlUrl = options.graphqlUrl ?? `${this.apiUrl}/graphql`;
    this.apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    this.maxPages = options.maxPages ?? 50;
    this.now = options.now ?? (() => new Date());
  }

  /** Whether reads travel with another credential than writes. */
  get readsApart(): boolean {
    return this.readTransport !== this.transport;
  }

  private headers(accept: string | undefined): Record<string, string> {
    return { accept: accept ?? JSON_ACCEPT, "x-github-api-version": this.apiVersion };
  }

  private url(call: RestCall): string {
    const url = new URL(`${this.apiUrl}${call.path}`);
    for (const [key, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private send(call: RestCall, url: string): Promise<HttpResponse> {
    const reads = call.method === "GET" && call.asWriter !== true;
    const transport = reads ? this.readTransport : this.transport;
    return transport.request({
      method: call.method,
      url,
      headers: this.headers(call.accept),
      ...(call.body === undefined ? {} : { body: call.body }),
      ...(call.repo === undefined ? {} : { repo: call.repo }),
      ...(call.identity === undefined ? {} : { identity: call.identity }),
      ...(call.signal === undefined ? {} : { signal: call.signal }),
      ...(call.tailBytes === undefined ? {} : { tailBytes: call.tailBytes }),
    });
  }

  /** Sends one REST call and returns the raw response. Error statuses arrive as `HostError` from the transport. */
  rest(call: RestCall): Promise<HttpResponse> {
    return this.send(call, this.url(call));
  }

  /** Sends one REST call and returns its JSON body. A missing or cut-off body is `transient`, not an empty answer. */
  async json(call: RestCall): Promise<unknown> {
    const response = await this.rest(call);
    if (response.json === undefined) {
      throw new HostError("transient", `GitHub answered ${call.method} ${call.path} without JSON`);
    }
    return response.json;
  }

  /**
   * Reads every page of a REST list.
   *
   * @param pick Extracts the item array from a page for the endpoints that
   * wrap it in an object; by default the page itself must be an array.
   * @param done Optional early stop, asked about each whole page; that page
   * is included. It is the only way a list ends before the last page without
   * throwing.
   * @throws `HostError("truncated")` when the page cap is reached with pages left.
   */
  async paginate(
    call: RestCall,
    pick: (page: unknown) => readonly unknown[] = (page) => reqArray(page, "", call.path),
    done?: (page: readonly unknown[]) => boolean,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    const origin = new URL(this.apiUrl).origin;
    let url: string | undefined = this.url({
      ...call,
      query: { ...call.query, per_page: PAGE_SIZE },
    });
    for (let page = 0; url !== undefined; page += 1) {
      if (page >= this.maxPages) {
        throw new HostError("truncated", `${call.path} has more than ${String(page)} pages`);
      }
      const response = await this.send(call, url);
      if (response.json === undefined) {
        throw new HostError("transient", `GitHub answered ${call.path} without JSON`);
      }
      const batch = pick(response.json);
      items.push(...batch);
      if (done?.(batch) === true) return items;
      url = nextLink(response.headers["link"]);
      if (url !== undefined && new URL(url).origin !== origin) {
        throw new HostError("validation", `${call.path}: pagination link leaves the API origin`);
      }
    }
    return items;
  }

  /**
   * Reads at most `maxPages` pages. Unlike {@link paginate}, a list that
   * continues past the cap is returned with `cutOff: true` instead of
   * throwing, so the caller can tell "there is more" from "this is all".
   * `done` stops after the page it accepts; that stop is not a cut-off.
   * The next page is the `Link` header, followed only on this API origin.
   */
  async readCapped(
    call: RestCall,
    maxPages: number,
    done?: (page: readonly unknown[]) => boolean,
  ): Promise<{ readonly items: readonly unknown[]; readonly cutOff: boolean }> {
    const items: unknown[] = [];
    const origin = new URL(this.apiUrl).origin;
    let url: string | undefined = this.url({
      ...call,
      query: { ...call.query, per_page: PAGE_SIZE },
    });
    for (let page = 0; url !== undefined; page += 1) {
      if (page >= maxPages) return { items, cutOff: true };
      const response = await this.send(call, url);
      if (response.json === undefined) {
        throw new HostError("transient", `GitHub answered ${call.path} without JSON`);
      }
      const batch = reqArray(response.json, "", call.path);
      items.push(...batch);
      if (done?.(batch) === true) return { items, cutOff: false };
      url = nextLink(response.headers["link"]);
      if (url !== undefined && new URL(url).origin !== origin) {
        throw new HostError("validation", `${call.path}: pagination link leaves the API origin`);
      }
    }
    return { items, cutOff: false };
  }

  /**
   * Runs one GraphQL operation and returns `data`.
   * Mutations and queries both go through here; the caller decides what is
   * safe to repeat.
   */
  async graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    context: CallContext = {},
  ): Promise<JsonRecord> {
    // A query reads; only a mutation needs a credential that can write.
    const reads = /^\s*query\b/u.test(query) && context.asWriter !== true;
    const transport = reads ? this.readTransport : this.transport;
    const response = await transport.request({
      method: "POST",
      url: this.graphqlUrl,
      headers: this.headers(undefined),
      body: { query, variables },
      ...(context.repo === undefined ? {} : { repo: context.repo }),
      ...(context.identity === undefined ? {} : { identity: context.identity }),
      ...(context.pastWritePause === undefined ? {} : { pastWritePause: true }),
      limitIn: (answer) => {
        const errors = isRecord(answer.json) ? answer.json["errors"] : undefined;
        if (!Array.isArray(errors) || errors.length === 0) return null;
        const error = this.graphqlError(errors, answer, reads);
        return error instanceof RateLimited ? error : null;
      },
    });
    const body = response.json;
    if (!isRecord(body)) throw new HostError("transient", "GitHub answered GraphQL without JSON");
    if (Array.isArray(body["errors"]) && body["errors"].length > 0) {
      const errors = body["errors"] as readonly unknown[];
      const remaining = context.allowMissingCommentNodes
        ? errors.filter((error) => !missingCommentNode(error))
        : errors;
      if (remaining.length > 0) throw this.graphqlError(remaining, response, reads);
    }
    return reqRecord(body, "data", "GraphQL response");
  }

  /**
   * Reads every page of one GraphQL connection. The query must take an
   * `$after: String` variable and select `pageInfo { hasNextPage endCursor }`
   * and `nodes` on the connection that `select` returns.
   *
   * @throws `HostError("truncated")` when the page cap is reached with pages left.
   */
  async graphqlAll(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    select: (data: JsonRecord) => unknown,
    context: CallContext = {},
  ): Promise<unknown[]> {
    const nodes: unknown[] = [];
    let after: string | undefined;
    for (let page = 0; ; page += 1) {
      if (page >= this.maxPages) {
        throw new HostError("truncated", `a GraphQL list has more than ${String(page)} pages`);
      }
      const data = await this.graphql(query, { ...variables, after: after ?? null }, context);
      const connection = readConnection(select(data));
      nodes.push(...connection.nodes);
      if (!connection.hasNextPage) return nodes;
      if (connection.endCursor === undefined) {
        throw new HostError("truncated", "a GraphQL list reported more pages without a cursor");
      }
      after = connection.endCursor;
    }
  }

  /**
   * The error of an answer that lists errors. An error without a `type` says
   * nothing about a mutation: it may come after the change was made. So its
   * outcome is unknown (`transient`), whatever else the list or the headers
   * say, also about a rate limit; for a query it is `validation`.
   */
  private graphqlError(
    errors: readonly unknown[],
    response: HttpResponse,
    reads: boolean,
  ): HostError {
    // Only the documented `type` codes are reported. Messages can quote
    // user-controlled text, so they stay out of errors and logs.
    const types = errors.map((error) =>
      isRecord(error) && typeof error["type"] === "string" ? error["type"] : "UNKNOWN",
    );
    const summary = `GitHub GraphQL error: ${[...new Set(types)].join(", ")}`;
    // First: a rate limit counts as proof that nothing was done.
    if (!reads && types.includes("UNKNOWN")) return new HostError("transient", summary);
    // A GraphQL rate limit arrives as status 200 with an error list; the
    // headers say which limit it was and when to come back.
    const retryAfter = Number(response.headers["retry-after"]);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      const resetAt = pauseEnd(this.now().getTime() + retryAfter * 1000, this.now());
      return new RateLimited(summary, "secondary", resetAt);
    }
    const spent = response.headers["x-ratelimit-remaining"] === "0";
    if (types.includes("RATE_LIMITED") || spent) {
      const reset = Number(response.headers["x-ratelimit-reset"]);
      const resetAt =
        Number.isFinite(reset) && reset > 0
          ? resetOnOwnClock(reset, response.headers, this.now())
          : new Date(this.now().getTime() + 60_000);
      return new RateLimited(summary, "primary", resetAt);
    }
    if (types.includes("NOT_FOUND")) return new HostError("not_found", summary);
    if (types.includes("FORBIDDEN") || types.includes("INSUFFICIENT_SCOPES")) {
      return new HostError("forbidden", summary);
    }
    return new HostError("validation", summary);
  }
}

function missingCommentNode(value: unknown): boolean {
  if (!isRecord(value) || value["type"] !== "NOT_FOUND" || !Array.isArray(value["path"])) {
    return false;
  }
  // Exactly one node of the list, not something inside a node that exists.
  return value["path"].length === 2 && value["path"][0] === "nodes";
}

/** Reads `pageInfo` and `nodes` from a connection; a connection without them is not an empty list. */
export function readConnection(value: unknown): Connection {
  const connection = reqRecord(value, "", "GraphQL connection");
  const nodes = reqArray(connection, "nodes", "GraphQL connection");
  const pageInfo = reqRecord(connection, "pageInfo", "GraphQL connection");
  const hasNextPage = pageInfo["hasNextPage"];
  if (typeof hasNextPage !== "boolean") {
    throw new HostError("validation", "GraphQL connection: pageInfo.hasNextPage is missing");
  }
  const endCursor = pageInfo["endCursor"];
  return { nodes, hasNextPage, endCursor: typeof endCursor === "string" ? endCursor : undefined };
}
