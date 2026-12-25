import { HostError } from "../types.js";
import type { ForgeIdentity, HttpResponse, RepoRef } from "../types.js";
import { withQuery } from "./context.js";
import type { GiteaContext } from "./context.js";
import { unexpected } from "./wire.js";

/** Options for {@link listAll}. */
export interface ListOptions {
  readonly repo: RepoRef;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly identity?: ForgeIdentity;
  /**
   * False for endpoints whose reference lists no `page` and `limit`
   * parameters: one request is sent, and a `next` link is still followed if
   * the instance sends one.
   */
  readonly paged?: boolean;
  /** Stops early (the list is then complete for the caller's purpose) once a page satisfies this. */
  readonly stopAfter?: (page: readonly unknown[]) => boolean;
}

/** True when a `Link` header names a `next` page. */
export function hasNextLink(link: string | undefined): boolean {
  if (link === undefined) return false;
  return link.split(",").some((part) => /;\s*rel="?next"?\s*(;|$)/iu.test(part.trim()));
}

function totalCount(response: HttpResponse): number | undefined {
  const raw = response.headers["x-total-count"];
  if (raw === undefined || !/^[0-9]+$/u.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

/**
 * Reads every item of a list, or throws `truncated`. It never returns a
 * partial list: a missed review thread or comment would be read as "nothing
 * there".
 *
 * Completion is decided from what the instance says, in this order: a `Link`
 * header with `rel="next"` means more; otherwise `x-total-count` is compared
 * with what was collected; a `Link` header without `next` is the last page; with
 * neither header, pages are read until an empty one. Page size is not used as a signal, because an instance may cap it
 * below what was asked.
 */
export async function listAll(
  context: GiteaContext,
  path: string,
  options: ListOptions,
): Promise<unknown[]> {
  const paged = options.paged ?? true;
  const items: unknown[] = [];
  for (let page = 1; page <= context.maxPages; page += 1) {
    const query = paged
      ? { ...options.query, page, limit: context.pageSize }
      : page === 1
        ? { ...options.query }
        : { ...options.query, page };
    const response = await context.transport.request({
      method: "GET",
      path: withQuery(path, query),
      repo: options.repo,
      ...(options.identity === undefined ? {} : { identity: options.identity }),
    });
    if (!Array.isArray(response.json)) throw unexpected("a list endpoint did not return an array");
    const batch = response.json as readonly unknown[];
    items.push(...batch);
    if (options.stopAfter?.(batch) === true) return items;

    const link = response.headers["link"];
    if (hasNextLink(link)) {
      if (batch.length === 0) break;
      continue;
    }
    // A `Link` header without `next` is the last page of several.
    if (link !== undefined && link.trim() !== "") return items;
    const total = totalCount(response);
    if (total !== undefined) {
      if (items.length >= total) return items;
      if (batch.length === 0) break;
      continue;
    }
    if (!paged || batch.length === 0) return items;
  }
  throw new HostError("truncated", "the list could not be read to its end");
}
