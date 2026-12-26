import { HostError, RateLimited } from "../types.js";
import type { ForgeIdentity, HttpMethod, HttpResponse, HttpTransport } from "../types.js";
import type { RepoRef, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { commitId, parseBitbucketSlug } from "./config.js";
import type { ResolvedBitbucketOptions } from "./config.js";
import { asString, digString, needRecord, unexpected } from "./wire.js";
import type { Wire } from "./wire.js";

/** How long to stay away after a 429 that names no retry time. Bitbucket's quota is a rolling hour and it documents no reset header. */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 5 * 60 * 1000;

const SHA_CACHE_LIMIT = 2000;

/**
 * Turns a Bitbucket error response into the typed error the rest of Hail
 * branches on. A transport for this forge applies it to every non-success
 * status. The message carries the status and at most a short, single-line
 * excerpt of Bitbucket's own message; never a header or a credential.
 *
 * 429 is "not now": the reset is the `Retry-After` header when Bitbucket sends
 * one, otherwise {@link DEFAULT_RATE_LIMIT_WAIT_MS} from `now`. 555 is
 * Bitbucket's documented "took too long, retry later" status.
 */
export function bitbucketErrorFromResponse(
  status: number,
  headers: Readonly<Record<string, string>>,
  json: unknown,
  now: Date,
): HostError {
  const detail = (digString(json, "error", "message") ?? "").replace(/\s+/gu, " ").slice(0, 200);
  const message = `bitbucket: HTTP ${String(status)}${detail === "" ? "" : `: ${detail}`}`;
  if (status === 429) {
    const seconds = Number(headers["retry-after"]);
    const waitMs =
      Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RATE_LIMIT_WAIT_MS;
    return new RateLimited(message, "primary", new Date(now.getTime() + waitMs));
  }
  if (status === 401 || status === 403) return new HostError("forbidden", message, status);
  if (status === 404) return new HostError("not_found", message, status);
  if (status === 409) return new HostError("conflict", message, status);
  if (status >= 500) return new HostError("transient", message, status);
  return new HostError("validation", message, status);
}

/** One request through the client. */
export interface ClientRequest {
  readonly method: HttpMethod;
  /** Path relative to the API base, starting with `/`. */
  readonly path: string;
  readonly repo: RepoRef;
  readonly body?: unknown;
  readonly identity?: ForgeIdentity;
}

/**
 * The adapter's only way to the network: every call goes through the injected
 * `HttpTransport`, lists are complete or throw `truncated`, and a pagination
 * link is followed only when it stays under the configured API base, so a
 * response body can never redirect the credential to another host.
 */
export class BitbucketClient {
  private readonly shaCache = new Map<string, Sha>();

  constructor(
    readonly transport: HttpTransport,
    readonly options: ResolvedBitbucketOptions,
  ) {}

  /** Sends one request. A 555 is reported as `transient` whatever the transport made of it. */
  async send(request: ClientRequest): Promise<HttpResponse> {
    try {
      return await this.transport.request({
        method: request.method,
        path: request.path,
        repo: request.repo,
        headers: { accept: "application/json" },
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(request.identity === undefined ? {} : { identity: request.identity }),
      });
    } catch (err) {
      if (err instanceof HostError && err.status === 555 && err.kind !== "transient") {
        throw new HostError("transient", err.message, 555, { cause: err });
      }
      throw err;
    }
  }

  /** GETs a JSON object, or throws `validation` when the body is something else. */
  async getObject(path: string, repo: RepoRef): Promise<Wire> {
    const response = await this.send({ method: "GET", path, repo });
    return needRecord(response.json, `response of GET ${path.split("?")[0] ?? ""}`);
  }

  /** GETs a text body (a diff). */
  async getText(path: string, repo: RepoRef): Promise<string> {
    const response = await this.transport.request({ method: "GET", path, repo });
    return response.text;
  }

  /**
   * Reads every page of a paginated collection by following `next`. Throws
   * `truncated` past `maxPages`: a partial list could hide an unresolved
   * thread or a failing check, so it is never returned.
   */
  async list(path: string, repo: RepoRef): Promise<Wire[]> {
    const out: Wire[] = [];
    let page = await this.send({ method: "GET", path, repo });
    for (let pages = 1; ; pages += 1) {
      const body = needRecord(page.json, "paginated response");
      const values = body["values"];
      if (!Array.isArray(values)) throw unexpected("paginated response has no values array");
      for (const value of values) out.push(needRecord(value, "paginated value"));
      const next = body["next"];
      if (next === undefined || next === null) return out;
      if (pages >= this.options.maxPages) {
        throw new HostError(
          "truncated",
          `bitbucket: list exceeds ${String(this.options.maxPages)} pages`,
        );
      }
      page = await this.transport.request({
        method: "GET",
        url: this.trustedNext(next),
        repo,
        headers: { accept: "application/json" },
      });
    }
  }

  /**
   * The full id for a commit id Bitbucket abbreviated. Pull request
   * objects carry short hashes, while a review, an approval and a merge must
   * name an exact commit. The mapping is immutable, so it is cached in memory
   * (a cache only: losing it costs one request).
   */
  async fullSha(slug: string, hash: string, forgeId: string): Promise<Sha> {
    const short = commitId(hash);
    if (isFullCommitId(short)) return short;
    const key = `${slug.toLowerCase()} ${short}`;
    const cached = this.shaCache.get(key);
    if (cached !== undefined) return cached;
    const { workspace, repo } = parseBitbucketSlug(slug);
    const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}/commit/${short}`;
    const commit = await this.getObject(path, { forgeId, slug });
    const full = (asString(commit["hash"]) ?? "").toLowerCase();
    if (!isFullCommitId(full) || !full.startsWith(short)) {
      throw unexpected("commit.hash is not the full id of the requested commit");
    }
    if (this.shaCache.size >= SHA_CACHE_LIMIT) this.shaCache.clear();
    this.shaCache.set(key, full);
    return full;
  }

  private trustedNext(next: unknown): string {
    const url = asString(next);
    if (url === null || !url.startsWith(`${this.options.apiBase}/`)) {
      throw unexpected("pagination link leaves the configured API base");
    }
    return url;
  }
}
