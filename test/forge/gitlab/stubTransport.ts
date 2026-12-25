import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";

type Reply = HttpResponse | Error;

/** A successful JSON response. */
export function ok(
  json: unknown,
  headers: Record<string, string> = {},
  status = 200,
): HttpResponse {
  return { status, headers, json, text: JSON.stringify(json), notModified: false };
}

/** A successful plain-text response. */
export function okText(text: string): HttpResponse {
  return { status: 200, headers: {}, json: undefined, text, notModified: false };
}

/**
 * A scripted `HttpTransport`. Replies are queued per `METHOD path` (the path
 * without its query, or the absolute URL); the last reply of a queue repeats.
 * A request nobody scripted fails the test, and an `Error` reply is thrown the
 * way the real transport throws a `HostError` for an error status.
 */
export class StubTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  private readonly replies = new Map<string, Reply[]>();

  on(method: string, target: string, ...replies: Reply[]): this {
    this.replies.set(`${method} ${target}`, replies);
    return this;
  }

  request(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const target = request.url ?? (request.path ?? "").split("?")[0] ?? "";
    const queue = this.replies.get(`${request.method} ${target}`);
    const reply = queue !== undefined && queue.length > 1 ? queue.shift() : queue?.[0];
    if (reply === undefined) {
      return Promise.reject(new Error(`unscripted request: ${request.method} ${target}`));
    }
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  }

  /** The query of the n-th request, parsed. */
  query(index: number): URLSearchParams {
    return new URLSearchParams((this.requests[index]?.path ?? "").split("?")[1] ?? "");
  }
}
