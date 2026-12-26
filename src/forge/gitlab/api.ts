import { isValidRepoSlug } from "../../util/threadKey.js";
import { HostError } from "../types.js";
import type { ForgeIdentity, HttpMethod, HttpResponse, HttpTransport } from "../types.js";
import type { RateBudget, RepoRef } from "../types.js";
import { budgetFromHeaders } from "./rateLimit.js";
import { asArray } from "./wire.js";

/** Query parameters; undefined members are left out. */
export type Query = Readonly<Record<string, string | number | boolean | undefined>>;

/** Items asked for per page: the documented maximum. */
const PER_PAGE = 100;

/** One call to the REST API. */
export interface ApiCall {
  readonly method?: HttpMethod;
  /** Path below `/api/v4`, starting with `/`. */
  readonly path: string;
  readonly query?: Query;
  readonly body?: unknown;
  readonly repo?: RepoRef;
  readonly identity?: ForgeIdentity;
}

/**
 * The adapter's view of the GitLab REST API (v4). Every request goes through
 * the shared `HttpTransport`, which adds the credential and throws a typed
 * `HostError` for an error status.
 */
export interface GitLabApi {
  /** The instance URL in canonical form. */
  readonly instance: string;
  readonly forgeId: string;
  /** One request; the parsed JSON body. */
  json(call: ApiCall): Promise<unknown>;
  /** One request; the body as text (raw diffs, job logs). */
  text(call: ApiCall): Promise<string>;
  /** Every item of a paginated list, or `HostError("truncated")`. Never a partial list. */
  all(call: ApiCall): Promise<readonly unknown[]>;
  /** `/projects/<url-encoded path>` for a repository on this instance, plus `rest`. */
  project(repo: RepoRef, rest?: string): string;
  /** The request budgets last reported by the instance. */
  budgets(): RateBudget[];
}

const PATH_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;

/**
 * True for a GitLab project path such as `group/sub/project`: a valid slug
 * whose segments use only the characters GitLab allows in a path. This keeps
 * `.` and `..` segments and anything needing escaping out of URLs and keys.
 */
export function isGitLabProjectPath(slug: string): boolean {
  return isValidRepoSlug(slug) && slug.split("/").every((part) => PATH_SEGMENT_RE.test(part));
}

/** The `rel="next"` target of a `Link` header, or null. */
export function nextLink(header: string | undefined): string | null {
  if (header === undefined) return null;
  for (const part of header.split(",")) {
    const match = /<([^<>]+)>\s*;\s*rel="?next"?/iu.exec(part);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

function withQuery(path: string, query: Query | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? path : `${path}?${text}`;
}

/**
 * Builds the API client for one instance.
 *
 * Invariants: a repository reference for another forge instance is refused
 * before any request is made; a slug is validated and URL-encoded, never
 * spliced raw into a path; a pagination link is followed only when it stays
 * under this instance's API root, so a credential is never sent elsewhere.
 */
export function createGitLabApi(deps: {
  readonly transport: HttpTransport;
  readonly instance: string;
  readonly forgeId: string;
  readonly maxPages?: number;
}): GitLabApi {
  const { transport, instance, forgeId } = deps;
  const maxPages = deps.maxPages ?? 50;
  const apiRoot = "/api/v4";
  const seen = new Map<string, RateBudget>();

  const send = async (call: ApiCall, absoluteUrl?: string): Promise<HttpResponse> => {
    if (call.repo !== undefined && call.repo.forgeId !== forgeId) {
      throw new HostError("validation", `repository belongs to another forge, not ${forgeId}`);
    }
    const response = await transport.request({
      method: call.method ?? "GET",
      ...(absoluteUrl === undefined
        ? { path: withQuery(`${apiRoot}${call.path}`, call.query) }
        : { url: absoluteUrl }),
      ...(call.body === undefined
        ? {}
        : { body: call.body, headers: { "content-type": "application/json" } }),
      ...(call.repo === undefined ? {} : { repo: call.repo }),
      ...(call.identity === undefined ? {} : { identity: call.identity }),
    });
    const budget = budgetFromHeaders(response.headers);
    if (budget !== null) seen.set(budget.bucket, budget);
    return response;
  };

  return {
    instance,
    forgeId,
    json: async (call) => (await send(call)).json,
    text: async (call) => (await send(call)).text,
    all: async (call) => {
      const items: unknown[] = [];
      let response = await send({ ...call, query: { ...call.query, per_page: PER_PAGE } });
      for (let page = 1; ; page += 1) {
        items.push(...asArray(response.json, `page ${String(page)} of ${call.path}`));
        const link = nextLink(response.headers["link"]);
        const nextPage = response.headers["x-next-page"] ?? "";
        if (link === null && nextPage === "") return items;
        if (page >= maxPages) {
          throw new HostError(
            "truncated",
            `list ${call.path} has more than ${String(maxPages)} pages`,
          );
        }
        if (link !== null) {
          if (!link.startsWith(`${instance}${apiRoot}/`)) {
            throw new HostError("validation", "pagination link leaves the GitLab API root");
          }
          response = await send(call, link);
        } else {
          response = await send({
            ...call,
            query: { ...call.query, per_page: PER_PAGE, page: nextPage },
          });
        }
      }
    },
    project: (repo, rest = "") => {
      if (!isGitLabProjectPath(repo.slug)) {
        throw new HostError("validation", "not a GitLab project path");
      }
      return `/projects/${encodeURIComponent(repo.slug)}${rest}`;
    },
    budgets: () => [...seen.values()],
  };
}
