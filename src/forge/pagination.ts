import { HostError } from "./types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "./types.js";

/**
 * Parses a `link` response header into its relations, for example
 * `{ next: "https://…?page=2", last: "https://…?page=5" }`.
 * Entries it cannot read are ignored rather than guessed at.
 */
export function parseLinkHeader(value: string | undefined): Record<string, string> {
  const links: Record<string, string> = {};
  if (value === undefined) return links;
  for (const part of value.split(/,(?=\s*<)/u)) {
    // Each character can be read in one way only, so the time grows with the length of the header.
    const match = /^\s*<([^>]*)>\s*((?:;[^;]+)*)$/u.exec(part);
    if (match === null) continue;
    const url = match[1];
    const params = match[2];
    if (url === undefined || params === undefined) continue;
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/iu.exec(params);
    for (const name of (rel?.[1] ?? rel?.[2] ?? "").split(/\s+/u)) {
      if (name !== "") links[name.toLowerCase()] = url;
    }
  }
  return links;
}

function pageRequest(first: HttpRequest, url: string): HttpRequest {
  const request: { -readonly [K in keyof HttpRequest]: HttpRequest[K] } = { ...first, url };
  delete request.path;
  delete request.etag;
  return request;
}

/** Options for {@link paginate}. */
export interface PaginateOptions {
  /** The most pages that will be fetched. Needing more is `truncated`, never a short list. */
  readonly maxPages: number;
  /** The items of one page. Defaults to the body itself, which must then be an array. */
  readonly itemsOf?: (response: HttpResponse) => readonly unknown[] | undefined;
  /** The absolute URL of the next page, or undefined on the last. Defaults to the `link` header's `next`. */
  readonly nextOf?: (response: HttpResponse) => string | undefined;
}

/**
 * Reads every page of a list and returns all items, or throws.
 *
 * A caller that receives a list may rely on it being whole: an unresolved
 * review thread or a missing label on an unread page would otherwise go
 * unseen. So when the list is longer than `maxPages`, or a page is not a
 * list, this throws `HostError("truncated")` or `HostError("validation")`
 * instead of returning what it has. Next-page URLs are taken from the forge's
 * answer as given, never constructed, and the transport refuses any that
 * point at another origin.
 */
export async function paginate(
  transport: HttpTransport,
  first: HttpRequest,
  options: PaginateOptions,
): Promise<unknown[]> {
  const itemsOf =
    options.itemsOf ??
    ((response: HttpResponse) => (Array.isArray(response.json) ? response.json : undefined));
  const nextOf =
    options.nextOf ??
    ((response: HttpResponse) => parseLinkHeader(response.headers["link"])["next"]);
  const all: unknown[] = [];
  const seen = new Set<string>();
  let request = first;
  for (let page = 1; ; page += 1) {
    const response = await transport.request(request);
    const items = itemsOf(response);
    if (items === undefined) {
      throw new HostError("validation", `page ${String(page)} of the list is not a list`);
    }
    all.push(...items);
    const next = nextOf(response);
    if (next === undefined) return all;
    if (page >= options.maxPages) {
      throw new HostError(
        "truncated",
        `the list has more than ${String(options.maxPages)} pages; refusing to return part of it`,
      );
    }
    if (seen.has(next)) {
      throw new HostError("truncated", "the list's next-page links form a loop");
    }
    seen.add(next);
    request = pageRequest(first, next);
  }
}
