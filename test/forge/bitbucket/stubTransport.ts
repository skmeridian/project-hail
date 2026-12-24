import { HostError } from "../../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";

/** The API base the stub answers for. */
export const API = "https://api.bitbucket.org/2.0";

type Reply = unknown;

/**
 * A scripted `HttpTransport`. Routes are keyed by `METHOD path` (the path
 * relative to the API base, query included). A route value is a JSON body, a
 * function of the request, or an `Error` to throw. An unscripted request
 * fails the test with `not_found`, and every request is recorded.
 */
export class StubTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  private readonly routes = new Map<string, Reply[]>();

  /** Scripts replies for a route. Several replies are served in order; the last one repeats. */
  on(route: string, ...replies: Reply[]): this {
    this.routes.set(route, replies);
    return this;
  }

  /** The `METHOD path` of every request so far. */
  calls(): string[] {
    return this.requests.map((request) => `${request.method} ${keyOf(request)}`);
  }

  request(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const replies = this.routes.get(`${request.method} ${keyOf(request)}`);
    const reply = replies !== undefined && replies.length > 1 ? replies.shift() : replies?.[0];
    if (replies === undefined) {
      return Promise.reject(
        new HostError("not_found", `stub: no route for ${keyOf(request)}`, 404),
      );
    }
    const value: unknown =
      typeof reply === "function" ? (reply as (r: HttpRequest) => unknown)(request) : reply;
    if (value instanceof Error) return Promise.reject(value);
    if (typeof value === "string") return Promise.resolve(response(200, undefined, value));
    return Promise.resolve(response(200, value, JSON.stringify(value)));
  }
}

function keyOf(request: HttpRequest): string {
  if (request.path !== undefined) return request.path;
  const url = request.url ?? "";
  return url.startsWith(API) ? url.slice(API.length) : url;
}

function response(status: number, json: unknown, text: string): HttpResponse {
  return { status, headers: {}, json, text, notModified: false };
}
