import type { z } from "zod";

import { HostError } from "../types.js";
import type { ForgeIdentity, HttpMethod, HttpResponse, HttpTransport } from "../types.js";
import type { RateBudget, RepoRef } from "../types.js";
import { API_VERSION } from "./apiVersion.js";
import { rateBudgetFromHeaders } from "./rateLimit.js";
import { decode, listOf } from "./wire.js";

/** Query parameters of one call. `undefined` values are left out. */
export type AdoQuery = Readonly<Record<string, string | number | boolean | undefined>>;

/** Per-call options. */
export interface AdoCallOptions {
  readonly repo?: RepoRef;
  readonly identity?: ForgeIdentity;
  /** Overrides the pinned Git API version (used by the policy endpoint). */
  readonly apiVersion?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Limits that keep one list read bounded. */
export interface AdoClientLimits {
  /** Items requested per page. */
  readonly pageSize: number;
  /** Pages read before a list is declared `truncated`. */
  readonly maxPages: number;
}

const DEFAULT_LIMITS: AdoClientLimits = { pageSize: 100, maxPages: 20 };

/**
 * The one place this adapter builds Azure DevOps requests. It guarantees that
 * every request names an explicit `api-version`, that a list is returned whole
 * or fails as `truncated` (never a silent prefix), and that a success response
 * without the expected JSON is an error rather than an empty answer.
 */
export class AdoClient {
  private readonly limits: AdoClientLimits;
  private budget: RateBudget | null = null;
  private readonly now: () => Date;

  constructor(
    private readonly transport: HttpTransport,
    options: { limits?: Partial<AdoClientLimits>; now?: () => Date } = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.now = options.now ?? (() => new Date());
  }

  /** The most recent rate budget the service reported, or null when it has reported none. */
  lastBudget(): RateBudget | null {
    return this.budget;
  }

  /** Sends a request and returns the raw response. Errors arrive as `HostError` from the transport. */
  async send(
    method: HttpMethod,
    path: string,
    query: AdoQuery = {},
    body?: unknown,
    options: AdoCallOptions = {},
  ): Promise<HttpResponse> {
    const response = await this.transport.request({
      method,
      path: withQuery(path, { ...query, "api-version": options.apiVersion ?? API_VERSION }),
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body }),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.identity === undefined ? {} : { identity: options.identity }),
    });
    const budget = rateBudgetFromHeaders(response.headers, this.now());
    if (budget !== null) this.budget = budget;
    return response;
  }

  /** Sends a request and decodes its JSON body, or throws `validation`. */
  async json<T extends z.ZodType>(
    schema: T,
    what: string,
    method: HttpMethod,
    path: string,
    query: AdoQuery = {},
    body?: unknown,
    options: AdoCallOptions = {},
  ): Promise<z.infer<T>> {
    return decodeBody(schema, what, await this.send(method, path, query, body, options));
  }

  /**
   * Reads a list from an endpoint that documents no paging parameters. If the
   * service nevertheless signals that more entries exist (a continuation
   * token header), the list is `truncated`: the adapter does not know how to
   * read the rest, and a partial list could hide an unresolved thread.
   */
  async list<T extends z.ZodType>(
    item: T,
    what: string,
    path: string,
    query: AdoQuery = {},
    options: AdoCallOptions = {},
  ): Promise<z.infer<T>[]> {
    const response = await this.send("GET", path, query, undefined, options);
    if ((response.headers[CONTINUATION_HEADER] ?? "") !== "") {
      throw new HostError("truncated", `the service returned only part of the ${what}`);
    }
    return decodeBody(listOf(item), what, response).value;
  }

  /**
   * Reads every page of a `$top`/`$skip` list. A page shorter than `$top` ends
   * the list; reaching the page limit throws `truncated`.
   */
  async listPaged<T extends z.ZodType>(
    item: T,
    what: string,
    path: string,
    query: AdoQuery = {},
    options: AdoCallOptions & { topParam?: string; skipParam?: string } = {},
  ): Promise<z.infer<T>[]> {
    const top = options.topParam ?? "$top";
    const skip = options.skipParam ?? "$skip";
    const all: z.infer<T>[] = [];
    for (let page = 0; page < this.limits.maxPages; page += 1) {
      const paged = { ...query, [top]: this.limits.pageSize, [skip]: all.length };
      const response = await this.send("GET", path, paged, undefined, options);
      const items = decodeBody(listOf(item), what, response).value;
      all.push(...items);
      if (items.length < this.limits.pageSize) return all;
    }
    throw new HostError(
      "truncated",
      `more than ${String(this.limits.maxPages * this.limits.pageSize)} ${what} entries; refusing a partial list`,
    );
  }
}

/** The response header Azure DevOps uses to say a list continues. */
export const CONTINUATION_HEADER = "x-ms-continuationtoken";

function decodeBody<T extends z.ZodType>(
  schema: T,
  what: string,
  response: HttpResponse,
): z.infer<T> {
  if (response.json === undefined) {
    // Azure DevOps answers some unauthenticated calls with a sign-in page and a success status.
    throw new HostError(
      "validation",
      `Azure DevOps answered ${what} without a JSON body`,
      response.status,
    );
  }
  return decode(schema, response.json, what);
}

/** Appends query parameters to a path. Values are percent-encoded; names are written as documented. */
export function withQuery(path: string, query: AdoQuery): string {
  const pairs = Object.entries(query)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`);
  return pairs.length === 0 ? path : `${path}?${pairs.join("&")}`;
}
